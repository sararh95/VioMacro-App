import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useAuth } from '../../app/providers/auth-context';
import { useAppStore } from '../../app/providers/store';
import { getCachedRecipes, getMissingServerRecipeIds, getRecipe, getRecipeCacheSession, invalidateRecipeCache, isRecipeCacheCancelledError, isRecipeCacheFresh, loadCachedRecipes, subscribeRecipeCache, type Recipe } from '../recipes/recipeService';
import { findMissingRecipeIds } from '../recipes/lib/recipe-cache';
import { batchBehavior } from '../recipes/card-view/portions';
import { cookDateFor, freezeNote, plannedMealCount, shiftCookDate } from './lib/cook-day';
import { createEmptyPlan } from './lib/plan-generator';
import { getGoalName, getGoalTargets, goalOn, keepPastGoals, ownGoal, weekGoal } from './lib/plan-goal';
import {
    MEAL_PLANNER_VIEW_DATE_KEY, encodePlannerWeekChoice, isPlannerWeekOutdated, renewPlannerWeekChoice,
    resolvePlannerWeek, stepPlannerWeek, wakingGestureClicks,
} from './lib/planner-week';
import { generateAiMealPlan } from '../../services/aiService';
import { generateGroceryList } from '../groceries/shopping-generator';
import { getGeneratedGroceryPlanIds } from '../groceries/shoppingService';
import RecipeDetail from '../recipes/components/RecipeDetail';
import RecipePicker from '../recipes/components/RecipePicker';
import GuidedCooking from '../recipes/components/GuidedCooking';
import { PlanGenerationWizard } from './components/PlanGenerationWizard';
import { PlanSettingsModal } from './components/PlanSettingsModal';
import { PlanPromptModal } from './components/PlanPromptModal';
import { GapSolverModal } from './components/GapSolverModal';
import { getMealPlanByDate, type MealPlan, type MealPlanMeal } from './planService';
import { PlanDraftConflictError, planOnScreen, type PlanDraftOptions, type SavedPlanVersion } from './plan-drafts';
import { addDays, formatDateKey, getStartOfWeek, getWeekStartKey, toLocalDateKey } from '../../shared/date-utils';
import { recipeInitial, recipeTint } from '../../shared/visuals';
import RecipeImage from '../../shared/recipe-image';

type MacroTotals = { calories: number; protein: number; carbs: number; fat: number };
type BatchMealType = 'breakfast' | 'lunch' | 'dinner' | 'snack';
type WizardSettings = {
    batchLunch: boolean;
    batchMealType?: string;
    includeSmoothie: boolean;
    includeTea: boolean;
    includeSnacks: boolean;
};
type PlannerNotice = {
    tone: 'success' | 'error' | 'info';
    message: string;
} | null;
type AiMeal = Omit<MealPlanMeal, 'id' | 'isEaten' | 'recipeId'> & { recipeId: string | null };
type AiDay = Omit<MealPlan['days'][number], 'date' | 'totalCalories'> & {
    meals: AiMeal[];
    totalCalories?: number;
};
type AiPlan = Omit<MealPlan, 'id' | 'weekStart' | 'weekEnd' | 'days'> & {
    days: AiDay[];
};

function getInitialPlannerViewDate() {
    return resolvePlannerWeek(window.sessionStorage.getItem(MEAL_PLANNER_VIEW_DATE_KEY));
}

function toRecipeMealType(type: MealPlanMeal['type']): Recipe['mealType'] {
    return type === 'smoothie' ? 'smoothie' : type === 'tea' ? 'snack' : type;
}

function isBatchMealType(value: string): value is BatchMealType {
    return ['breakfast', 'lunch', 'dinner', 'snack'].includes(value);
}

function getPlanMacroTotals(plan: MealPlan | null) {
    const days = plan?.days.filter(day => day.meals.length > 0) ?? [];
    const totals = days.flatMap(day => day.meals).reduce((sum, meal) => ({
        calories: sum.calories + meal.calories,
        protein: sum.protein + meal.protein,
        carbs: sum.carbs + meal.carbs,
        fat: sum.fat + meal.fat,
    }), { calories: 0, protein: 0, carbs: 0, fat: 0 });
    const count = days.length || 1;
    return {
        calories: totals.calories / count,
        protein: totals.protein / count,
        carbs: totals.carbs / count,
        fat: totals.fat / count,
        dayCount: days.length,
    };
}

/**
 * R9: drops the clicks of the gesture that woke a stale Planner (the rule is
 * `wakingGestureClicks`). Only a click that lands inside the Planner is
 * dropped. The menu and the top bar did not change under the pointer, so a
 * click or a key press there is what the user meant.
 *
 * The guard is gone after one second, so a later click, made by any means, is
 * the user's own. Known limits: a press held for more than a second, and a
 * second click that comes after the quiet time, are not dropped.
 */
const WAKING_GUARD_MS = 1000;

function dropClicksOfWakingGesture(wokenBy: Event, planner: () => HTMLElement | null) {
    const gesture = wakingGestureClicks(wokenBy.timeStamp, wokenBy.type === 'pointerdown');
    const onPointerDown = (event: Event) => gesture.pointerDown(event.timeStamp);
    const onClick = (event: Event) => {
        if (gesture.isFromWakingGesture(event.timeStamp) && event.target instanceof Node && planner()?.contains(event.target)) {
            event.preventDefault();
            event.stopPropagation();
        }
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.setTimeout(() => {
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('pointerdown', onPointerDown, true);
    }, WAKING_GUARD_MS);
}

/**
 * R9: a Planner that stays open must not keep showing an old week.
 *
 * The week on screen lives in React state, so a page left open (a laptop that
 * slept, a phone tab that stayed in memory) showed the same week for days.
 * Each time the user is back at the Planner (the page shows again, gets focus,
 * or is touched or typed in), the stored choice is checked with the same rule
 * a fresh visit uses. While it is fresh, its age is reset: the memory runs
 * from when the Planner was last used. Once it is stale and is not this week,
 * the screen starts again on this week. A new key remounts it, so a dialog
 * left open on the old week closes too. The old screen is gone before the
 * click of the gesture that woke it arrives, and that click is dropped, so
 * the gesture cannot tick a meal in either week. Unsaved drafts live in the
 * store and are kept.
 */
export default function MealPlanner() {
    const [visit, setVisit] = useState(0);
    const plannerRef = useRef<HTMLDivElement>(null);
    // Not read: a new value re-renders the header, so "This week" appears when
    // the week changes under a choice that is still fresh.
    const [, setCurrentWeek] = useState(() => getWeekStartKey());

    useEffect(() => {
        const check = (event: Event) => {
            if (document.visibilityState !== 'visible') return;
            const saved = window.sessionStorage.getItem(MEAL_PLANNER_VIEW_DATE_KEY);
            const now = new Date();
            const renewed = renewPlannerWeekChoice(saved, now);
            if (renewed) {
                window.sessionStorage.setItem(MEAL_PLANNER_VIEW_DATE_KEY, renewed);
            } else if (isPlannerWeekOutdated(saved, now)) {
                // Stored first, so a second event in the same burst finds this
                // week already stored and the screen restarts once.
                window.sessionStorage.setItem(MEAL_PLANNER_VIEW_DATE_KEY, encodePlannerWeekChoice(now, now));
                dropClicksOfWakingGesture(event, () => plannerRef.current);
                setVisit(count => count + 1);
            }
            setCurrentWeek(getWeekStartKey(now));
        };
        document.addEventListener('visibilitychange', check);
        window.addEventListener('pageshow', check);
        window.addEventListener('focus', check);
        document.addEventListener('pointerdown', check, true);
        document.addEventListener('keydown', check, true);
        return () => {
            document.removeEventListener('visibilitychange', check);
            window.removeEventListener('pageshow', check);
            window.removeEventListener('focus', check);
            document.removeEventListener('pointerdown', check, true);
            document.removeEventListener('keydown', check, true);
        };
    }, []);

    // `contents`: the wrapper marks what belongs to the Planner and adds no box of its own.
    return <div ref={plannerRef} className="contents"><MealPlannerScreen key={visit} /></div>;
}

function MealPlannerScreen() {
    const { user } = useAuth();
    const {
        userSettings,
        draftPlan,
        planDrafts,
        draftMetadata,
        draftStorageError,
        confirmingPlanWeeks,
        planSaveRevision,
        setDraftPlan: setStoredDraftPlan,
        confirmPlan,
        activePlan: contextActivePlan,
        toggleMealCompletion,
        refreshPlan,
        refreshGrocery,
        groceryItems,
        groceryReady,
        loading: storeLoading
    } = useAppStore();

    // Navigation & View State
    const [viewMode, setViewMode] = useState<'day' | 'week' | 'month'>('week');
    const [viewDate, setViewDate] = useState(getInitialPlannerViewDate);
    const [fetchedPlan, setFetchedPlan] = useState<MealPlan | null>(null);
    // AUD-050: identifies the most recent plan request; older replies are dropped.
    const planRequestRef = useRef(0);

    // Weekend/Late Week Prompts
    const [showWeekendPrompt, setShowWeekendPrompt] = useState(false);

    // Use draft if available (persistence), otherwise fallback to fetchedPlan, then contextActivePlan
    // If neither, we show the "Generate" placeholder
    const displayPlan = useMemo(() => {
        const targetWeekStart = getWeekStartKey(viewDate);

        // 1. Check Draft
        if (planDrafts[targetWeekStart]) return planDrafts[targetWeekStart];

        // 2. Check the copy a tick made, and Fetched
        const saved = planOnScreen(draftPlan?.weekStart === targetWeekStart ? draftPlan : null,
            fetchedPlan?.weekStart === targetWeekStart ? fetchedPlan : null);
        if (saved) return saved;

        // 3. Check Context Active
        if (contextActivePlan && contextActivePlan.weekStart === targetWeekStart) return contextActivePlan;

        return null;
    }, [planDrafts, draftPlan, fetchedPlan, contextActivePlan, viewDate]);

    const setDraftPlan = useCallback((plan: MealPlan | null, options: PlanDraftOptions = {}) => {
        generationCancelSeqRef.current += 1;
        const week = options.weekStart ?? plan?.weekStart;
        // G35: a draft carries the saved version of the plan it was made from, the one on
        // screen. Taking it from another copy let an old week pass the check in saveMealPlan.
        const basePlan = displayPlan?.weekStart === week ? displayPlan
            : fetchedPlan?.weekStart === week ? fetchedPlan
                : contextActivePlan?.weekStart === week ? contextActivePlan : null;
        setStoredDraftPlan(plan, { ...options, basePlan, sourceMetadata: week ? draftMetadata[week] : undefined });
    }, [setStoredDraftPlan, displayPlan, fetchedPlan, contextActivePlan, draftMetadata]);
    const displayPlanRef = useRef(displayPlan);
    const viewWeekRef = useRef(getWeekStartKey(viewDate));
    const draftMetadataRef = useRef(draftMetadata);
    const cloneRequestRef = useRef(0);
    const recipeRequestRef = useRef(0);
    const generationSeqRef = useRef(0);
    const generationCancelSeqRef = useRef(0);
    const activeGenerationIdRef = useRef<number | null>(null);
    displayPlanRef.current = displayPlan;
    viewWeekRef.current = getWeekStartKey(viewDate);
    draftMetadataRef.current = draftMetadata;
    useEffect(() => () => {
        cloneRequestRef.current += 1;
        recipeRequestRef.current += 1;
        generationCancelSeqRef.current += 1;
        activeGenerationIdRef.current = null;
    }, []);

    // Prompt State
    const [promptModalOpen, setPromptModalOpen] = useState(false);
    const [dismissedPromptWeek, setDismissedPromptWeek] = useState<string | null>(null);
    /**
     * AUD-130: which week the plan fetch has actually finished checking.
     *
     * The auto-prompt used to fire on a 500 ms wall-clock timer "to avoid prompt
     * flashing while fetching" -- a guess at how long a network read takes. On a
     * slow connection it fires before the answer arrives; on a fast one it waits
     * for nothing. Firing on the answer instead is both correct and instant.
     */
    const [checkedWeek, setCheckedWeek] = useState<string | null>(null);
    const [failedWeek, setFailedWeek] = useState<string | null>(null);
    const [weekLoadAttempt, setWeekLoadAttempt] = useState(0);


    const saving = !!confirmingPlanWeeks[getWeekStartKey(viewDate)];
    const [conflict, setConflict] = useState<{ week: string; version: SavedPlanVersion | null } | null>(null);
    const [addingToList, setAddingToList] = useState(false);
    const addingToListRef = useRef(false);
    const [saved, setSaved] = useState(false);
    const isDirty = !!planDrafts[getWeekStartKey(viewDate)];
    const [plannerNotice, setPlannerNotice] = useState<PlannerNotice>(null);

    // Batch State
    const [batchMealType, setBatchMealType] = useState<'breakfast' | 'lunch' | 'dinner' | 'snack'>('lunch');
    const [batchTypeModalOpen, setBatchTypeModalOpen] = useState(false);

    // Detail view state
    const [selectedRecipe, setSelectedRecipe] = useState<Recipe | null>(null);
    const [showGuidedCooking, setShowGuidedCooking] = useState(false);
    const [cookingServings, setCookingServings] = useState<number | undefined>();
    const [userRecipes, setUserRecipes] = useState<Recipe[]>([]);
    const [loadingUserRecipes, setLoadingUserRecipes] = useState(false);
    const [userRecipesError, setUserRecipesError] = useState<string | null>(null);
    const [isGeneratingPlan, setIsGeneratingPlan] = useState(false);
    const activeRecipeUidRef = useRef<string | null>(null);
    const recipeSessionRef = useRef(0);
    const confirmRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Manual Planning State
    const [pickerOpen, setPickerOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [wizardOpen, setWizardOpen] = useState(false);
    const [batchPickerOpen, setBatchPickerOpen] = useState(false);
    const [activeSlot, setActiveSlot] = useState<{ dayIndex: number, type: MealPlanMeal['type'], mealId?: string } | null>(null);
    const [gapSolverOpen, setGapSolverOpen] = useState(false);
    const gapSolverOpenRef = useRef(false);
    gapSolverOpenRef.current = gapSolverOpen;
    const [gapSolverData, setGapSolverData] = useState<{ dayIndex: number, dayName: string, current: MacroTotals } | null>(null);
    const [batchCookLunch, setBatchCookLunch] = useState(false);
    const [includeSmoothie, setIncludeSmoothie] = useState(false);
    const [includeTea, setIncludeTea] = useState(false);

    const handleClosePromptModal = () => {
        setDismissedPromptWeek(getWeekStartKey(viewDate));
        setPromptModalOpen(false);
    };

    useEffect(() => {
        window.sessionStorage.setItem(MEAL_PLANNER_VIEW_DATE_KEY, encodePlannerWeekChoice(viewDate));
    }, [viewDate]);

    // Clone Last Week Function
    const handleCloneLastWeek = async () => {
        if (!user) return;
        const request = ++cloneRequestRef.current;
        const startingPlan = displayPlan;
        const startingWeek = getWeekStartKey(viewDate);
        setPlannerNotice(null);
        try {
            const targetStartDate = getStartOfWeek(viewDate);
            const weekDays = 7;
            const previousWeekStart = addDays(targetStartDate, -weekDays);
            const previousPlan = await getMealPlanByDate(user.uid, getWeekStartKey(previousWeekStart));

            if (request !== cloneRequestRef.current || viewWeekRef.current !== startingWeek
                || displayPlanRef.current !== startingPlan) {
                if (request === cloneRequestRef.current) setPlannerNotice({
                    tone: 'info', message: 'Clone cancelled. Your newer edits are still here.',
                });
                return;
            }

            if (!previousPlan) {
                setPlannerNotice({
                    tone: 'info',
                    message: 'No previous saved plan was found to clone. Start from scratch or generate a new week instead.'
                });
                return;
            }

            if ((isDirty || startingPlan?.days.some(day => day.meals.length > 0))
                && !window.confirm('Replace this week with last week’s plan? Your current changes will be replaced.')) return;

            const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
            const clonedDays = Array.from({ length: weekDays }, (_, i) => {
                const sourceDay = previousPlan.days[i];
                const newDate = new Date(targetStartDate);
                newDate.setDate(targetStartDate.getDate() + i);
                return {
                    ...(sourceDay || {
                        dayName: dayNames[i],
                        totalCalories: 0,
                        meals: []
                    }),
                    date: toLocalDateKey(newDate),
                    dayName: sourceDay?.dayName || dayNames[i],
                    totalCalories: sourceDay?.totalCalories || 0,
                    meals: (sourceDay?.meals || []).map(m => ({
                        ...m, isEaten: false, id: crypto.randomUUID(),
                        ...(m.cookDate && { cookDate: shiftCookDate(m.cookDate, weekDays) }),
                    }))
                };
            });

            const clonedPlan: MealPlan = {
                ...previousPlan,
                // A new week starts with today's goal, not with the goal of the week it came from.
                ...(userSettings?.dailyCalorieTarget && { dailyTargets: getGoalTargets(userSettings, userSettings.dailyCalorieTarget) }),
                ...(userSettings && { goal: getGoalName(userSettings) }),
                id: undefined, // New ID will be generated on save
                weekStart: toLocalDateKey(targetStartDate),
                weekEnd: clonedDays[6].date,
                days: clonedDays,
                isAiGenerated: false
            };

            setDraftPlan(keepPastGoals(userSettings, clonedPlan, startingPlan));
            setPlannerNotice({
                tone: 'success',
                message: 'Previous saved plan cloned into this week. Review it, then confirm the plan when it looks right.'
            });

        } catch (error) {
            console.error("Clone failed:", error);
            setPlannerNotice({
                tone: 'error',
                message: 'Could not clone the previous week. Please try again or start from scratch.'
            });
        }
    };

    const handleSettingsSave = (newTargets: { calories: number; protein: number; carbs: number; fat: number }) => {
        if (!displayPlan) return;
        setDraftPlan(displayPlan ? {
            ...displayPlan,
            dailyTargets: newTargets,
            days: displayPlan.days.map(day => ({ ...day, ownGoal: ownGoal(newTargets, Date.now()) }))
        } : null);
    };

    const handleBatchSelect = (recipe: Recipe) => {
        if (!displayPlan) return;

        const newPlan = { ...displayPlan, days: displayPlan.days.map(day => ({ ...day, meals: [...day.meals] })) };
        const targetType = batchMealType || 'lunch';
        const cookDate = batchBehavior(recipe) === 'scales' ? cookDateFor(newPlan.weekStart) : undefined;

        // Update ALL slots for the valid type
        newPlan.days.forEach((day) => {
            // G36: a meal already eaten is a record, not a plan: that day stays as it is.
            if (day.meals.some(m => m.type === targetType && m.isEaten)) return;

            // Remove existing meals of this type to replace them
            const meals = day.meals.filter(m => m.type !== targetType);

            const newMeal: MealPlanMeal = {
                id: crypto.randomUUID(),
                recipeId: recipe.id,
                name: recipe.title,
                type: targetType,
                calories: recipe.calories,
                protein: recipe.protein,
                carbs: recipe.carbs,
                fat: recipe.fat,
                imageUrl: recipe.imageUrl,
                tag: recipe.tags[0],
                ...(cookDate && { cookDate }),
            };

            meals.push(newMeal);

            // Re-sort: tea:1, smoothie:2, b:3, l:4, t:?, d:5... wait, user said tea/smoothie first
            const order = { 'tea': 1, 'smoothie': 2, 'breakfast': 3, 'lunch': 4, 'dinner': 5, 'snack': 6 };
            meals.sort((a, b) => (order[a.type as keyof typeof order] || 99) - (order[b.type as keyof typeof order] || 99));

            day.meals = meals;
            day.totalCalories = meals.reduce((sum, m) => sum + m.calories, 0);
        });

        setDraftPlan(newPlan);
        setBatchPickerOpen(false);
    };

    // Sync store plan logic removed - we use draftPlan || weekPlan directly
    // If we generate a NEW plan, we want to replace the view immediately.

    // If we have no active plan and no local plan, but have settings, we might want to show shell?
    // The store initializes activePlan as null if none.
    // Let's wait for userRecipes then trigger shell creation if needed, OR just show "Generate" button.
    // The previous code showed a shell.

    // AUD-050 / AUD-015: clear account-scoped recipes on sign-out or user switch,
    // and load them lazily from the shared cache only when Magic Suggest or
    // plan generation actually needs the full library.
    useEffect(() => {
        recipeSessionRef.current += 1;
        generationCancelSeqRef.current += 1;
        activeGenerationIdRef.current = null;
        activeRecipeUidRef.current = user?.uid ?? null;
        setIsGeneratingPlan(false);
        if (!user) {
            setUserRecipes([]);
            setLoadingUserRecipes(false);
            setUserRecipesError(null);
            return () => {
                recipeSessionRef.current += 1;
                generationCancelSeqRef.current += 1;
                activeGenerationIdRef.current = null;
                activeRecipeUidRef.current = null;
            };
        }
        const cached = getCachedRecipes(user.uid);
        setUserRecipes(cached ? cached.recipes : []);
        setLoadingUserRecipes(false);
        setUserRecipesError(null);
        const unsubscribe = subscribeRecipeCache(user.uid, (nextEntry, reason) => {
            if (activeRecipeUidRef.current !== user.uid) return;
            if (reason === 'empty-partial') {
                // Clear displayed suggestions immediately before revalidating so a
                // deleted recipe cannot remain clickable while the server check runs.
                setUserRecipes([]);
                if (gapSolverOpenRef.current) {
                    void ensureUserRecipesRef.current({ forceRefresh: true });
                }
                return;
            }
            if (reason === 'invalidate') {
                if (gapSolverOpenRef.current) {
                    void ensureUserRecipesRef.current({ forceRefresh: true });
                }
                return;
            }
            if (!nextEntry) return;
            setUserRecipes(nextEntry.recipes);
            setUserRecipesError(null);
        });
        return () => {
            unsubscribe();
            if (confirmRefreshTimerRef.current !== null) {
                clearTimeout(confirmRefreshTimerRef.current);
                confirmRefreshTimerRef.current = null;
            }
            recipeSessionRef.current += 1;
            generationCancelSeqRef.current += 1;
            activeGenerationIdRef.current = null;
            activeRecipeUidRef.current = null;
        };
    }, [user]);

    const ensureUserRecipes = useCallback(async (
        options: { forceRefresh?: boolean } = {},
    ): Promise<{ status: 'ok'; recipes: Recipe[] } | { status: 'error' } | { status: 'cancelled' }> => {
        if (!user) return { status: 'cancelled' };
        const uid = user.uid;
        const startSession = recipeSessionRef.current;
        const isCurrentSession = () =>
            recipeSessionRef.current === startSession && activeRecipeUidRef.current === uid;

        const forceRefresh = options.forceRefresh === true;
        const cached = getCachedRecipes(uid);
        if (!forceRefresh && cached && isRecipeCacheFresh(uid)) {
            if (!isCurrentSession()) return { status: 'cancelled' };
            setUserRecipes(cached.recipes);
            setUserRecipesError(null);
            return { status: 'ok', recipes: cached.recipes };
        }

        if (cached && cached.recipes.length > 0 && !forceRefresh) {
            setUserRecipes(cached.recipes);
            setUserRecipesError(null);
        } else {
            setLoadingUserRecipes(true);
            setUserRecipesError(null);
        }

        const cacheSession = getRecipeCacheSession();
        try {
            const { recipes } = await loadCachedRecipes(uid, {
                forceRefresh: forceRefresh || Boolean(cached),
                expectedSession: cacheSession,
            });
            if (!isCurrentSession()) return { status: 'cancelled' };
            setUserRecipes(recipes);
            setUserRecipesError(null);
            return { status: 'ok', recipes };
        } catch (error) {
            if (!isCurrentSession() || isRecipeCacheCancelledError(error)) {
                return { status: 'cancelled' };
            }
            console.error("Error loading recipes:", error);
            // Re-read the live cache instead of reusing the pre-await snapshot,
            // and never treat a failed refresh of an empty cache as confirmed empty.
            const currentCached = getCachedRecipes(uid);
            if (!forceRefresh && currentCached && currentCached.recipes.length > 0) {
                setUserRecipes(currentCached.recipes);
                setUserRecipesError(null);
                return { status: 'ok', recipes: currentCached.recipes };
            }
            setUserRecipes([]);
            setUserRecipesError('Could not load your recipes. Please try again.');
            return { status: 'error' };
        } finally {
            if (isCurrentSession()) setLoadingUserRecipes(false);
        }
    }, [user]);
    const ensureUserRecipesRef = useRef(ensureUserRecipes);
    ensureUserRecipesRef.current = ensureUserRecipes;

    // Effect to fetch plan when viewDate changes
    /**
     * AUD-050 / AUD-015: see Dashboard. This one needs a different guard.
     *
     * A plain `cancelled` boolean was tried first and made things worse -- it
     * turned a passing spec into a 1-in-6 failure, because the effect re-ran
     * mid-flight and the cleanup cancelled the request that was about to answer.
     * A sequence number ignores a superseded reply while still letting the
     * newest one land.
     *
     * AUD-086: the dependency list used to carry `refreshPlan`, which is never
     * called in this body. It was there to force a refetch, and it worked only
     * as a side effect of its identity churning whenever the store's activePlan
     * changed -- so saving a plan issued a second, redundant Firestore query.
     *
     * AUD-014 made that identity stable, which removed the accidental trigger
     * along with the waste. `contextActivePlan` is the thing that actually
     * changed, so the effect now depends on it directly: one refetch when the
     * plan really changes, and none otherwise. Without this, `fetchedPlan` could
     * shadow a fresher context plan for the same week after a save.
     */
    useEffect(() => {
        if (!user || viewMode !== 'week') return;

        const requestId = planRequestRef.current + 1;
        planRequestRef.current = requestId;
        setCheckedWeek(null);
        setFailedWeek(null);

        const fetchPlan = async () => {
            const weekStart = getWeekStartKey(viewDate);
            try {
                const plan = await getMealPlanByDate(user.uid, weekStart, { confirmEmpty: true });
                if (planRequestRef.current !== requestId) return;
                setFetchedPlan(plan);
                // AUD-130: only a successful read can open the empty-week prompt.
                setCheckedWeek(weekStart);
            } catch (error) {
                if (planRequestRef.current !== requestId) return;
                console.error('Failed to load planner week:', error);
                setFailedWeek(weekStart);
            }
        };

        fetchPlan();
    }, [user, viewDate, viewMode, contextActivePlan, weekLoadAttempt, planSaveRevision]);

    // Auto-Prompt for Plan Creation
    useEffect(() => {
        if (viewMode !== 'week') return;
        if (promptModalOpen || wizardOpen) return;
        if (dismissedPromptWeek === getWeekStartKey(viewDate)) return;

        // AUD-130: two conditions replace the 500 ms timer.
        //
        // 1. Only once this week's plan read has finished. The timer was a guess
        //    at how long that takes; the answer itself is exact.
        // An interaction guard was tried here too -- "do not prompt once the user
        // has clicked anything" -- and was wrong: navigating to a new empty week
        // is an interaction, and it is exactly when suggesting a plan is the
        // point. Determinism is the fix; suppression is not.
        if (checkedWeek !== getWeekStartKey(viewDate)) return;
        if (displayPlan) return;

        setPromptModalOpen(true);
    }, [displayPlan, viewMode, viewDate, promptModalOpen, wizardOpen, dismissedPromptWeek, checkedWeek]);

    // Saturday Check on load
    useEffect(() => {
        const today = new Date();
        if (today.getDay() === 6) { // Saturday
            // Proactively suggest planning for next week if we are on current week view?
            // Or just let the user navigate?
            // User said: "always when is Saturday, the app should ask us to meal plan"
            // Let's trigger it if we are on "Today" view and it's Saturday.
            // But we likely defaulted to 'week'.
        }
    }, []);


    const handleWizardGenerate = async (settings: WizardSettings) => {
        setPlannerNotice(null);
        setBatchCookLunch(settings.batchLunch);
        setIncludeSmoothie(settings.includeSmoothie);
        setIncludeTea(settings.includeTea);

        if (settings.batchMealType && isBatchMealType(settings.batchMealType)) {
            setBatchMealType(settings.batchMealType);
        }

        if (activeGenerationIdRef.current !== null) return;
        const startSession = recipeSessionRef.current;
        const startUid = user?.uid ?? null;
        const startWeek = getWeekStartKey(viewDate);
        const startDraftRevision = draftMetadataRef.current[startWeek]?.revision ?? null;
        const generationId = ++generationSeqRef.current;
        const startCancelSeq = generationCancelSeqRef.current;
        const isCurrentSession = () =>
            startUid !== null && recipeSessionRef.current === startSession && activeRecipeUidRef.current === startUid;
        const isCurrentGeneration = () =>
            isCurrentSession()
            && activeGenerationIdRef.current === generationId
            && generationCancelSeqRef.current === startCancelSeq
            && viewWeekRef.current === startWeek
            && (draftMetadataRef.current[startWeek]?.revision ?? null) === startDraftRevision;

        activeGenerationIdRef.current = generationId;
        setIsGeneratingPlan(true);
        try {
            let availableRecipes: Recipe[];
            try {
                // Force a fresh server read before AI generation so recipes deleted
                // in another tab before Planner mounted are never sent to AI.
                const recipeResult = await ensureUserRecipes({ forceRefresh: true });
                if (!isCurrentGeneration() || recipeResult.status === 'cancelled') {
                    return;
                }
                if (recipeResult.status === 'error') {
                    setPlannerNotice({
                        tone: 'error',
                        message: 'Could not load your recipes right now. Check your connection and try again.'
                    });
                    return;
                }
                availableRecipes = recipeResult.recipes;
            } catch {
                if (isCurrentGeneration()) {
                    setPlannerNotice({
                        tone: 'error',
                        message: 'Could not load your recipes right now. Check your connection and try again.'
                    });
                }
                return;
            }

            console.log("Generating plan...", { settings: !!userSettings, recipes: availableRecipes.length });
            if (!userSettings) {
                setPlannerNotice({
                    tone: 'error',
                    message: 'Please set up your profile in Settings before generating a meal plan.'
                });
                return;
            }
            if (availableRecipes.length === 0) {
                setPlannerNotice({
                    tone: 'error',
                    message: 'Add at least one recipe before generating a week. Open Recipes from the sidebar to add or import one.'
                });
                return;
            }

            if (!isCurrentGeneration()) return;
            // Resolve Targets for AI
            let aiSettings = {
                calories: userSettings.dailyCalorieTarget || 2000,
                protein: 0,
                carbs: 0,
                fat: 0
            };

            if (userSettings.macroMode === 'grams' && userSettings.macroTargets) {
                aiSettings = {
                    calories: userSettings.dailyCalorieTarget || 2000,
                    protein: userSettings.macroTargets.protein,
                    carbs: userSettings.macroTargets.carbs,
                    fat: userSettings.macroTargets.fat
                };
            } else {
                // Percentages
                const daily = aiSettings.calories;
                aiSettings.protein = Math.round((daily * (userSettings.macroSplit?.protein || 30) / 100) / 4);
                aiSettings.carbs = Math.round((daily * (userSettings.macroSplit?.carbs || 35) / 100) / 4);
                aiSettings.fat = Math.round((daily * (userSettings.macroSplit?.fat || 35) / 100) / 9);
            }

            // Use the viewDate which is already aligned to start of week
            const aiPlan = await generateAiMealPlan({
                userSettings: aiSettings,
                userRecipes: availableRecipes,
                preferences: {
                    batchLunch: settings.batchLunch,
                    batchMealType: settings.batchMealType,
                    includeSmoothie: settings.includeSmoothie,
                    includeTea: settings.includeTea,
                    includeSnacks: settings.includeSnacks
                }
            }) as AiPlan;

            if (!isCurrentGeneration()) return;

            // The Cloud Function returns a plan structure, but we need to hydrate dates and day names locally to match the viewDate
            const startDate = getStartOfWeek(viewDate);
            const hydratedPlan: MealPlan = {
                ...aiPlan,
                goal: getGoalName(userSettings),
                dailyTargets: aiSettings, // STRICT ENFORCEMENT: Use user settings, not AI suggestions
                id: undefined, // New plan
                weekStart: getWeekStartKey(startDate),
                weekEnd: toLocalDateKey(addDays(startDate, 6)),
                isAiGenerated: true,
                days: aiPlan.days.map((day, index) => {
                    const date = new Date(startDate);
                    date.setDate(startDate.getDate() + index);
                    // Ensure meals have IDs
                    const meals: MealPlanMeal[] = day.meals.map((m) => ({
                        ...m,
                        recipeId: m.recipeId ?? undefined,
                        id: crypto.randomUUID(),
                        isEaten: false
                    }));

                    return {
                        ...day,
                        date: toLocalDateKey(date),
                        dayName: date.toLocaleDateString('en-US', { weekday: 'long' }),
                        totalCalories: meals.reduce((sum, m) => sum + m.calories, 0),
                        meals
                    };
                })
            };

            const referencedRecipeIds = hydratedPlan.days.flatMap(day => day.meals.map(meal => meal.recipeId));
            const missingInCache = findMissingRecipeIds(
                referencedRecipeIds,
                startUid ? getCachedRecipes(startUid)?.recipes : null,
            );
            if (missingInCache.length > 0) {
                setPlannerNotice({
                    tone: 'error',
                    message: 'A recipe in the generated plan was deleted while generating. Please try again.'
                });
                return;
            }
            const missingOnServer = startUid
                ? await getMissingServerRecipeIds(startUid, referencedRecipeIds)
                : [];
            if (!isCurrentGeneration()) return;
            if (missingOnServer.length > 0) {
                if (startUid) invalidateRecipeCache(startUid);
                setPlannerNotice({
                    tone: 'error',
                    message: 'A recipe in the generated plan was deleted while generating. Please try again.'
                });
                return;
            }

            console.log("AI Plan generated:", hydratedPlan);
            setDraftPlan(keepPastGoals(userSettings, hydratedPlan, displayPlan));
            setWizardOpen(false);
            setPlannerNotice({
                tone: 'success',
                message: 'Generated a draft meal plan. Review it, then confirm the plan when it looks right.'
            });
        } catch (error) {
            if (!isCurrentGeneration()) return;
            console.error("Generation failed:", error);
            const message = error instanceof Error ? error.message : 'Unknown error';
            setPlannerNotice({
                tone: 'error',
                message: `Could not generate a meal plan: ${message}`
            });
        } finally {
            // Release busy ownership unconditionally for this request, even if
            // `setDraftPlan` or an intervening edit bumped `generationCancelSeqRef`.
            if (activeGenerationIdRef.current === generationId) {
                activeGenerationIdRef.current = null;
                setIsGeneratingPlan(false);
            }
        }
    };

    const handleCloseWizard = () => {
        generationCancelSeqRef.current += 1;
        activeGenerationIdRef.current = null;
        setIsGeneratingPlan(false);
        setWizardOpen(false);
    };

    const handleWizardEmpty = () => {
        if (displayPlan?.days.some(day => day.meals.length > 0)
            && !window.confirm('Start from scratch? Your current meals will be replaced in the draft.')) {
            handleCloseWizard();
            return;
        }
        generationCancelSeqRef.current += 1;
        activeGenerationIdRef.current = null;
        setIsGeneratingPlan(false);
        setWizardOpen(false);
        setPlannerNotice(null);
        const newPlan = createEmptyPlan(viewDate, userSettings);
        setDraftPlan(keepPastGoals(userSettings, newPlan, displayPlan));
    };



    const handlePlanWeekClick = () => {
        const today = new Date();
        const currentStart = getStartOfWeek(today);

        // Check if we are viewing the current week
        const isCurrentView = viewDate.getTime() === currentStart.getTime();

        if (isCurrentView) {
            // Check if it's Saturday (6) or Sunday (0)
            const day = today.getDay();
            if (day === 6 || day === 0) {
                setShowWeekendPrompt(true);
                return;
            }
        }

        // Otherwise just open wizard for the currently selected viewDate
        setWizardOpen(true);
    };

    // N1: every view moves by whole weeks, so the week on screen is always a
    // Monday week. The Day and Month views are placeholders with a week header.
    const handleNavigate = (direction: 'prev' | 'next' | 'today') => {
        const newDate = direction === 'today' ? getStartOfWeek(new Date()) : stepPlannerWeek(viewDate, direction);
        setPromptModalOpen(false);
        setDismissedPromptWeek(getWeekStartKey(newDate));
        setPlannerNotice(null);
        setViewDate(newDate);
    };

    const macroTotals = useMemo(() => getPlanMacroTotals(displayPlan), [displayPlan]);
    // The goal can change in the middle of a week, so the average meals are compared with the average goal.
    const averageGoal = useMemo(() => displayPlan
        ? weekGoal(userSettings, displayPlan, macroTotals.dayCount ? displayPlan.days.filter(day => day.meals.length > 0) : displayPlan.days)
        : undefined, [displayPlan, macroTotals, userSettings]);

    // Dynamic Plan Analysis
    const planAnalysis = useMemo(() => {
        if (!displayPlan || !averageGoal) return null;

        const targetCals = averageGoal.calories;
        const currentCals = macroTotals.calories;
        const diff = currentCals - targetCals;
        const diffLabel = Math.abs(diff) < 50 ? 'Maintenance' : diff < 0 ? `${Math.abs(Math.round(diff))}kcal Deficit` : `${Math.round(diff)}kcal Surplus`;

        // Diversity: Count unique recipe IDs
        const allMeals = displayPlan.days.flatMap(d => d.meals);
        const uniqueRecipes = new Set(allMeals.map(m => m.recipeId).filter(Boolean)).size;
        const totalSlots = allMeals.length;
        const diversityScore = totalSlots > 0 ? Math.round((uniqueRecipes / totalSlots) * 100) : 0;

        return {
            diffLabel,
            diversityScore,
            adherenceEst: diversityScore < 80 ? 'High' : 'Mod', // Less variety = easier prep = higher adherence
            message: diff < -200
                ? "This plan is below your calorie target. Consider adding an extra snack on training days."
                : diff > 200
                    ? "This plan exceeds your target. You might want to swap a dinner for a lighter option."
                    : "Plan is perfectly balanced to your targets. Great job!"
        };
    }, [displayPlan, macroTotals, averageGoal]);

    const handleConfirmPlan = async (replacementVersion?: SavedPlanVersion | null) => {
        if (!user || !displayPlan || saving) return;
        setPlannerNotice(null);
        try {
            const savedPlan = await confirmPlan(displayPlan, replacementVersion);
            if (!savedPlan) return;
            setConflict(null);
            setSaved(true);
            setFetchedPlan(savedPlan);
            if (confirmRefreshTimerRef.current !== null) {
                clearTimeout(confirmRefreshTimerRef.current);
            }
            confirmRefreshTimerRef.current = setTimeout(() => {
                confirmRefreshTimerRef.current = null;
                setSaved(false);
                refreshPlan?.();
            }, 1000);
        } catch (error) {
            if (error instanceof PlanDraftConflictError) {
                setConflict({ week: displayPlan.weekStart, version: error.savedVersion });
                return;
            }
            console.error('Failed to save meal plan:', error);
            setPlannerNotice({
                tone: 'error',
                message: 'Could not save this plan. Your changes are still here. Please try again.'
            });
        }
    };

    const handleMealClick = async (meal: MealPlanMeal) => {
        const recipeLookupId = meal.recipeId || meal.id;
        if (!user || !recipeLookupId) return;
        const request = ++recipeRequestRef.current;
        try {
            // Attempt to fetch full recipe details if it's a real recipe
            const recipe = await getRecipe(user.uid, recipeLookupId);
            if (request !== recipeRequestRef.current) return;
            setCookingServings(undefined);
            if (recipe) {
                setSelectedRecipe(recipe);
            } else {
                // If not found (or mock/custom meal), create object for display
                setSelectedRecipe({
                    id: meal.id,
                    title: meal.name,
                    calories: meal.calories,
                    protein: meal.protein || 0,
                    carbs: meal.carbs || 0,
                    fat: meal.fat || 0,
                    // AUD-083: these were 15 and 4, shown as though read from a
                    // real recipe. 0 renders as an em dash in the detail view.
                    cookTime: 0,
                    servings: 0,
                    imageUrl: meal.imageUrl || '',
                    mealType: toRecipeMealType(meal.type),
                    tags: meal.tag ? [meal.tag] : [],
                    folders: [],
                    ingredients: [],
                    instructions: []
                });
            }
        } catch (err) {
            if (request !== recipeRequestRef.current) return;
            // AUD-084: this was console.log (not even .error) with no user-facing
            // message, so a failed read looked exactly like a dead button.
            console.error('Could not load recipe details', err);
            setPlannerNotice({
                tone: 'error',
                message: 'Could not open that recipe. Please try again.',
            });
        }
    };

    const handleOpenPicker = (dayIndex: number, mealType: MealPlanMeal['type'], mealId?: string) => {
        setActiveSlot({ dayIndex, type: mealType, mealId });
        setPickerOpen(true);
    };

    const handleRecipeSelect = (recipe: Recipe) => {
        if (!activeSlot || !displayPlan) return;

        const { dayIndex, type, mealId } = activeSlot;
        const newPlan = { ...displayPlan, days: displayPlan.days.map(day => ({ ...day, meals: [...day.meals] })) };
        const day = newPlan.days[dayIndex];

        // G35: the week can change on another device while this list is open. Swap needs the
        // meal it was opened on. Add shows only on an empty slot (a day can hold more snacks).
        if (mealId ? !day.meals.some(m => m.id === mealId) : type !== 'snack' && day.meals.some(m => m.type === type)) {
            setPlannerNotice({ tone: 'info', message: `This ${type} was changed on another device. Nothing was replaced.` });
            setPickerOpen(false);
            setActiveSlot(null);
            return;
        }

        // Prepare meals array; Swap takes the old meal out
        const meals = day.meals.filter(m => m.id !== mealId);

        // Add new meal
        const newMeal: MealPlanMeal = {
            id: crypto.randomUUID(),
            recipeId: recipe.id,
            name: recipe.title,
            type: type as 'breakfast' | 'lunch' | 'dinner' | 'snack' | 'smoothie',
            calories: recipe.calories,
            protein: recipe.protein,
            carbs: recipe.carbs,
            fat: recipe.fat,
            imageUrl: recipe.imageUrl,
            tag: recipe.tags[0]
        };

        meals.push(newMeal);

        // Sort meals by type order: tea:1, smoothie:2, b:3, l:4, d:5, s:6
        const order = { 'tea': 1, 'smoothie': 2, 'breakfast': 3, 'lunch': 4, 'dinner': 5, 'snack': 6 };
        meals.sort((a, b) => (order[a.type as keyof typeof order] || 99) - (order[b.type as keyof typeof order] || 99));

        // Update day totals
        day.meals = meals;
        day.totalCalories = meals.reduce((sum, m) => sum + m.calories, 0);

        setDraftPlan(newPlan);
        setPickerOpen(false);
        setActiveSlot(null);
    };

    const handleOpenGapSolver = (dayIndex: number) => {
        if (!displayPlan) return;
        const day = displayPlan.days[dayIndex];

        // Calculate current for this day
        const current = {
            calories: day.meals.reduce((sum, m) => sum + (m.calories || 0), 0),
            protein: day.meals.reduce((sum, m) => sum + (m.protein || 0), 0),
            carbs: day.meals.reduce((sum, m) => sum + (m.carbs || 0), 0),
            fat: day.meals.reduce((sum, m) => sum + (m.fat || 0), 0),
        };

        setGapSolverData({
            dayIndex,
            dayName: day.dayName,
            current
        });
        setGapSolverOpen(true);
        void ensureUserRecipes();
    };

    const handleGapRecipeSelect = (recipe: Recipe) => {
        if (!gapSolverData || !displayPlan || loadingUserRecipes) return;
        if (user && recipe.id) {
            const cached = getCachedRecipes(user.uid);
            if (!cached || !cached.recipes.some(r => r.id === recipe.id)) return;
        }

        // Add as a new meal; nothing is replaced (the pick fills a calorie gap).
        // GA1: a day shows one meal of each type and every snack. When the day already has
        // a meal of the recipe's type, the pick is added as a snack, so it gets a card.
        const { dayIndex } = gapSolverData;
        const typeTaken = displayPlan.days[dayIndex].meals.some(m => m.type === recipe.mealType);

        // Prepare to add meal
        // Prepare to add meal
        // const day = displayPlan.days[dayIndex]; // Unused
        // ... (Similar logic to handleRecipeSelect but simpler)
        // ... (Similar logic to handleRecipeSelect but simpler)

        const newMeal: MealPlanMeal = {
            id: crypto.randomUUID(),
            recipeId: recipe.id,
            name: recipe.title,
            type: typeTaken ? 'snack' : recipe.mealType,
            calories: recipe.calories,
            protein: recipe.protein,
            carbs: recipe.carbs,
            fat: recipe.fat,
            imageUrl: recipe.imageUrl,
            tag: recipe.tags[0]
        };

        const newDays = [...displayPlan.days];
        const newMeals = [...newDays[dayIndex].meals, newMeal];

        // Sort
        const order = { 'tea': 1, 'smoothie': 2, 'breakfast': 3, 'lunch': 4, 'dinner': 5, 'snack': 6 };
        newMeals.sort((a, b) => (order[a.type as keyof typeof order] || 99) - (order[b.type as keyof typeof order] || 99));

        newDays[dayIndex] = {
            ...newDays[dayIndex],
            meals: newMeals,
            totalCalories: newMeals.reduce((sum, m) => sum + m.calories, 0)
        };

        setDraftPlan({ ...displayPlan, days: newDays });
        setGapSolverOpen(false);
        setGapSolverData(null);
    };

    const handleToggleMealStatus = async (dayIndex: number, mealId: string) => {
        if (!displayPlan) return;

        // Use local update fallback for now to support visual toggle on unsaved plans too
        const newWeekPlan = { ...displayPlan };
        const day = newWeekPlan.days[dayIndex];
        const mealIndex = day.meals.findIndex(m => m.id === mealId);

        if (mealIndex >= 0) {
            const meal = day.meals[mealIndex];
            const newStatus = !meal.isEaten;
            // AUD-081: `[...displayPlan.days]` copies the array but not the day
            // objects inside it, so assigning into newDays[i].meals mutated the
            // very object React was rendering -- and displayPlan can be the
            // store's activePlan, so this wrote to store state from outside the
            // reducer. Copy the day and its meals array too.
            const newDays = displayPlan.days.map((existingDay, index) =>
                index !== dayIndex
                    ? existingDay
                    : {
                        ...existingDay,
                        meals: existingDay.meals.map((m, i) =>
                            i === mealIndex ? { ...m, isEaten: newStatus } : m,
                        ),
                    },
            );
            setDraftPlan({ ...displayPlan, days: newDays }, {
                transient: !!displayPlan.id && !isDirty,
                localTick: meal.id,
            });

            // AUD-132: save for whichever SAVED plan is on screen, not only the
            // current week. A draft that has never been saved has no id and
            // nothing to write to, so it stays local until Confirm Plan.
            if (displayPlan.id && !isDirty) {
                // G-B: a refused tick is undone by the store, draft included.
                // Say so, as the grocery list does for its ticks.
                const failed = `Could not save your change to ${meal.name}. Please try again.`;
                const saved = await toggleMealCompletion(displayPlan.id, meal.id, newStatus, displayPlan);
                setPlannerNotice(current => saved
                    ? (current?.message === failed ? null : current)
                    : { tone: 'error', message: failed });
            }
        }
    };

    const handleAddToShoppingList = async () => {
        if (!user || addingToList || addingToListRef.current || !displayPlan) return;
        const startUid = user.uid;
        const targetPlan = displayPlan;
        const startWeek = targetPlan.weekStart;
        // AUD-085: this used to share the `saving` flag with Save Plan, so each
        // reported the other's progress.
        addingToListRef.current = true;
        setAddingToList(true);
        setPlannerNotice(null);
        try {
            // GA3 (D9): this is one list for all weeks, and a refresh replaces every
            // generated item. Never treat an unloaded or failed grocery read as an
            // empty list; wait for/fetch the real list before deciding whether to ask.
            let currentGroceries = groceryItems;
            if (!(groceryReady ?? true) || storeLoading?.grocery) {
                const loaded = await refreshGrocery({ reuseInFlight: true });
                if (activeRecipeUidRef.current !== startUid || viewWeekRef.current !== startWeek) return;
                if (loaded === null) {
                    setPlannerNotice({
                        tone: 'error',
                        message: 'Could not check your existing shopping list. Please try again.',
                    });
                    return;
                }
                currentGroceries = loaded;
            }
            const listPlanId = targetPlan.id ?? targetPlan.weekStart;
            let hasOtherWeekGenerated = currentGroceries.some(
                item => item.source === 'generated' && item.mealPlanId !== listPlanId,
            );
            // Always verify the exact server-side generated-item replacement scope
            // before skipping confirmation, so items past the 500-item display limit
            // (even after deleting a visible item) or items added in another tab can
            // never be deleted without asking.
            if (!hasOtherWeekGenerated) {
                const generatedPlanIds = await getGeneratedGroceryPlanIds(startUid);
                if (activeRecipeUidRef.current !== startUid || viewWeekRef.current !== startWeek) return;
                hasOtherWeekGenerated = generatedPlanIds.some(planId => planId !== listPlanId);
            }
            if (hasOtherWeekGenerated
                && !window.confirm(`Replace your shopping list with the week of ${formatDateKey(targetPlan.weekStart, { month: 'short', day: 'numeric' }, 'en-US')}? The items from another week's plan will be removed.`)) return;

            const result = await generateGroceryList(startUid, targetPlan, {
                allowReplaceOtherWeeks: hasOtherWeekGenerated,
            });
            // N6: meals whose recipe was deleted add nothing to the list. Say how
            // many, on success and also when nothing could be added.
            const leftOut = !result.missingRecipeMeals ? ''
                : result.missingRecipeMeals === 1 ? ' 1 meal has no recipe any more and was left out.'
                    : ` ${result.missingRecipeMeals} meals have no recipe any more and were left out.`;

            // AUD-079: there was no else branch. A failed generation produced no
            // message at all, and the reason the generator carefully returned was
            // thrown away. The most likely failure -- a plan whose meals have no
            // recipeId -- was completely silent.
            if (!result.success) {
                setPlannerNotice({
                    tone: 'error',
                    message: (result.message || 'Could not build a shopping list from this plan.') + leftOut,
                });
                return;
            }

            // AUD-080: generateGroceryList writes straight through the service
            // layer, and the Grocery page reads from the store, which nothing
            // told to reload. Items were added and then invisible until a full
            // browser reload remounted AppProvider.
            await refreshGrocery();

            setPlannerNotice({
                tone: 'success',
                message: result.count
                    ? `Added ${result.count} ${result.count === 1 ? 'item' : 'items'} to your shopping list.` +
                        (result.skippedCount ? ` Skipped ${result.skippedCount} ${result.skippedCount === 1 ? 'ingredient' : 'ingredients'} that could not be added.` : '') + leftOut
                    : (result.message || 'Your shopping list is already up to date.'),
            });
        } catch (err) {
            console.error('Failed to update shopping list', err);
            setPlannerNotice({
                tone: 'error',
                message: 'Could not update your shopping list. Please try again.',
            });
        } finally {
            addingToListRef.current = false;
            setAddingToList(false);
        }
    };


    const plannerActions = displayPlan ? (
        <div className="flex flex-wrap gap-3 w-full md:w-auto flex-shrink-0">
            <button
                onClick={handleAddToShoppingList}
                aria-label="Add to List"
                disabled={addingToList}
                className="flex-1 md:flex-none h-10 px-4 rounded-lg border border-surface-border text-white font-bold text-sm hover:bg-surface-border/50 transition-colors flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
            >
                <span className="material-symbols-outlined text-lg">shopping_cart</span>
                <span className="hidden sm:inline">{addingToList ? 'Adding…' : 'Add to List'}</span>
            </button>
            <button
                onClick={() => setSettingsOpen(true)}
                aria-label={isDirty ? "tune Preferences" : undefined}
                className="flex-1 md:flex-none h-10 px-4 rounded-lg border border-surface-border text-white font-bold text-sm hover:bg-surface-border/50 transition-colors flex items-center justify-center gap-2"
            >
                <span className="material-symbols-outlined text-lg">tune</span>
                <span className={isDirty ? "hidden sm:inline" : undefined}>Preferences</span>
            </button>
            <button
                onClick={() => handleConfirmPlan()}
                disabled={saving || (!!displayPlan.id && !isDirty)}
                className={`flex-1 md:flex-none h-10 px-6 rounded-lg font-bold text-sm transition-colors shadow-[0_0_15px_rgba(167,139,250,0.3)] flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed ${saved && !isDirty ? 'bg-green-500 text-white' : 'bg-primary text-white hover:bg-primary-hover active:scale-95'}`}
            >
                {saving ? (
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                ) : saved && !isDirty ? (
                    <span className="material-symbols-outlined text-lg">check</span>
                ) : (
                    <span className="material-symbols-outlined text-lg">check_circle</span>
                )}
                {saving ? 'Saving...' : saved && !isDirty ? 'Saved!' : 'Confirm Plan'}
            </button>
        </div>
    ) : null;

    const isDayView = viewMode === 'day';
    const isMonthView = viewMode === 'month';

    if (isDayView || isMonthView) {
        return (
            <div className="p-8 max-w-7xl mx-auto">
                {plannerNotice && (
                    <div className={PLANNER_BARS}>
                        <PlannerNoticeBanner
                            notice={plannerNotice}
                            onDismiss={() => setPlannerNotice(null)}
                        />
                    </div>
                )}
                <PlannerHeader
                    key={PLANNER_HEADER}
                    viewMode={viewMode}
                    setViewMode={setViewMode}
                    viewDate={viewDate}
                    onNavigate={handleNavigate}
                />
                {draftStorageError && !isDirty && <p role="alert" className="mb-4 rounded-xl border border-red-400/40 bg-surface-dark p-3 text-sm text-red-100">{draftStorageError}</p>}
                <div className="flex flex-col items-center justify-center min-h-[50vh] text-text-secondary">
                    <span className="material-symbols-outlined text-6xl mb-4">construction</span>
                    <h2 className="text-2xl font-bold">Coming Soon</h2>
                    <p className="max-w-md mx-auto mt-2">{isDayView ? 'Daily breakdown' : 'Monthly overview'} is currently under development.</p>
                </div>
            </div>
        );
    }

    if (!displayPlan && checkedWeek !== getWeekStartKey(viewDate)) {
        const failed = failedWeek === getWeekStartKey(viewDate);
        return (
            <div className="p-8 max-w-7xl mx-auto flex flex-col min-h-[50vh]">
                <PlannerHeader
                    key={PLANNER_HEADER}
                    viewMode={viewMode}
                    setViewMode={setViewMode}
                    viewDate={viewDate}
                    onNavigate={handleNavigate}
                />
                <div className="flex-1 flex flex-col items-center justify-center text-center mt-12">
                    <div role={failed ? 'alert' : 'status'} className="bg-surface-dark p-8 rounded-xl border border-surface-border max-w-md w-full">
                        <h2 className="text-2xl font-bold text-white mb-6">
                            {failed ? 'Could not load this week' : 'Loading'}
                        </h2>
                        {failed && (
                            <button
                                type="button"
                                onClick={() => setWeekLoadAttempt(attempt => attempt + 1)}
                                className="w-full py-3 bg-primary text-white font-bold rounded-xl hover:bg-primary-hover transition-colors"
                            >
                                Retry
                            </button>
                        )}
                    </div>
                </div>
            </div>
        );
    }

    if (!displayPlan) {
        return (
            <div className="p-8 max-w-7xl mx-auto flex flex-col min-h-[50vh]">
                {plannerNotice && (
                    <div className={PLANNER_BARS}>
                        <PlannerNoticeBanner
                            notice={plannerNotice}
                            onDismiss={() => setPlannerNotice(null)}
                        />
                    </div>
                )}
                <PlannerHeader
                    key={PLANNER_HEADER}
                    viewMode={viewMode}
                    setViewMode={setViewMode}
                    viewDate={viewDate}
                    onNavigate={handleNavigate}
                />
                {draftStorageError && !isDirty && <p role="alert" className="mb-4 rounded-xl border border-red-400/40 bg-surface-dark p-3 text-sm text-red-100">{draftStorageError}</p>}

                <div className="flex-1 flex flex-col items-center justify-center text-center mt-12">
                    <div className="bg-surface-dark p-8 rounded-xl border border-surface-border shadow-2xl max-w-md w-full">
                        <div className="inline-flex items-center justify-center w-20 h-20 rounded-full bg-primary/10 mb-6">
                            <span className="material-symbols-outlined text-5xl text-primary">calendar_add_on</span>
                        </div>

                        <h2 className="text-2xl font-black text-white mb-3">
                            Plan Week of {viewDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                        </h2>
                        <p className="text-text-secondary mb-8 leading-relaxed">
                            No plan found for this week. Create a new one or check other weeks!
                        </p>

                        <button
                            onClick={() => setPromptModalOpen(true)}
                            className="w-full py-4 bg-primary text-white font-bold rounded-xl hover:bg-primary-hover shadow-lg shadow-primary/20 transition-all transform hover:scale-[1.02] flex items-center justify-center gap-3"
                        >
                            <span className="material-symbols-outlined text-xl">add_circle</span>
                            Create New Plan
                        </button>
                    </div>

                    <PlanGenerationWizard
                        isOpen={wizardOpen}
                        onClose={handleCloseWizard}
                        onGenerate={handleWizardGenerate}
                        onEmpty={handleWizardEmpty}
                        isGenerating={isGeneratingPlan}
                    />

                    {/* Plan Prompt Modal - Global for Empty States */}
                    <PlanPromptModal
                        isOpen={promptModalOpen}
                        onClose={handleClosePromptModal}
                        onCreate={() => {
                            setPromptModalOpen(false);
                            setWizardOpen(true);
                        }}
                        onClone={() => {
                            // B4: the message bar is under every dialog. When there is nothing to clone, this
                            // question must not open again over the message that says so.
                            handleClosePromptModal();
                            handleCloneLastWeek();
                        }}
                        weekDate={viewDate}
                    />
                </div>
            </div>
        );
    }

    const recipePlannedMeals = selectedRecipe?.card && selectedRecipe.id
        ? plannedMealCount(displayPlan, selectedRecipe.id) : undefined;

    return (
        <div className="p-4 md:p-8 max-w-7xl mx-auto">
            {(isDirty || plannerNotice) && (
                <div className={PLANNER_BARS}>
                    {isDirty && (
                        <div role="status" className="rounded-xl border border-primary/50 bg-surface-dark p-3 shadow-lg">
                            <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                    <p className="text-sm font-bold text-white">Not saved yet</p>
                                    <p className="text-xs text-text-secondary">{draftStorageError || 'Draft kept on this device. Confirm to save your plan.'}</p>
                                </div>
                                <button
                                    onClick={() => {
                                        if (saving) return;
                                        const weekStart = getWeekStartKey(viewDate);
                                        setDraftPlan(null, { weekStart });
                                        setConflict(null);
                                        setSaved(false);
                                        setPlannerNotice(null);
                                        setDismissedPromptWeek(weekStart);
                                        setWeekLoadAttempt(attempt => attempt + 1);
                                    }}
                                    disabled={saving}
                                    className="h-10 shrink-0 rounded-lg border border-surface-border px-3 text-xs font-bold text-white hover:bg-surface-border disabled:cursor-wait disabled:opacity-50"
                                >
                                    Discard changes
                                </button>
                            </div>
                            {conflict?.week === getWeekStartKey(viewDate) && (
                                <div className="mt-3 rounded-lg border border-amber-300/50 p-3 text-sm text-white">
                                    <p>This week was changed on another device since this draft.</p>
                                    <p className="mt-1 text-xs text-text-secondary">Replace the saved week, or discard these changes to keep it.</p>
                                    <button onClick={() => handleConfirmPlan(conflict.version)} disabled={saving}
                                        className="mt-2 min-h-10 rounded-lg bg-primary px-3 font-bold text-background-dark disabled:opacity-50">
                                        Replace saved week
                                    </button>
                                </div>
                            )}
                            <div className="mt-3">{plannerActions}</div>
                        </div>
                    )}
                    {plannerNotice && (
                        <PlannerNoticeBanner
                            notice={plannerNotice}
                            onDismiss={() => setPlannerNotice(null)}
                        />
                    )}
                </div>
            )}
            <PlannerHeader
                viewMode={viewMode}
                setViewMode={setViewMode}
                viewDate={viewDate}
                onNavigate={handleNavigate}
            />
            {draftStorageError && !isDirty && <p role="alert" className="mb-4 rounded-xl border border-red-400/40 bg-surface-dark p-3 text-sm text-red-100">{draftStorageError}</p>}

            {/* Page Header */}
            <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-6 p-4 rounded-xl bg-surface-dark border border-surface-border mb-6 overflow-hidden">
                <div className="flex flex-col gap-2 flex-1 min-w-0">
                    <div className="flex items-center gap-3">
                        <h1 className="text-3xl md:text-4xl font-black leading-tight tracking-tight text-white">
                            {formatDateKey(displayPlan.weekStart, { month: 'short', day: 'numeric' }, 'en-US')}
                        </h1>
                        {displayPlan.isAiGenerated && (
                            <span className="px-2 py-1 rounded bg-primary/20 text-primary text-xs font-bold uppercase tracking-wider whitespace-nowrap">
                                Generated by AI
                            </span>
                        )}
                    </div>
                    <p className="text-text-secondary text-base font-normal truncate">
                        Goal: {displayPlan.goal}
                    </p>
                </div>
                {!isDirty && plannerActions}
            </div>

            {/* Macro Cards - Real-Time Orchestration */}
            <p className="mb-2 text-xs text-text-secondary">Average per day with meals ({macroTotals.dayCount} {macroTotals.dayCount === 1 ? 'day' : 'days'})</p>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
                <MacroCard
                    label="Daily Calories"
                    value={averageGoal?.calories || 2000}
                    unit="kcal"
                    current={macroTotals.calories}
                    icon="local_fire_department"
                    color="primary"
                    status={`${Math.round(macroTotals.calories)} / ${averageGoal?.calories || 2000}`}
                />
                <MacroCard
                    label="Protein"
                    value={averageGoal?.protein || 150}
                    unit="g"
                    current={macroTotals.protein}
                    icon="fitness_center"
                    color="primary"
                    status={`${Math.round(macroTotals.protein)}g / ${averageGoal?.protein || 150}g`}
                />
                <MacroCard
                    label="Carbs"
                    value={averageGoal?.carbs || 200}
                    unit="g"
                    current={macroTotals.carbs}
                    icon="bakery_dining"
                    color="yellow-400"
                    status={`${Math.round(macroTotals.carbs)}g / ${averageGoal?.carbs || 200}g`}
                />
                <MacroCard
                    label="Fats"
                    value={averageGoal?.fat || 70}
                    unit="g"
                    current={macroTotals.fat}
                    icon="water_drop"
                    color="blue-400"
                    status={`${Math.round(macroTotals.fat)}g / ${averageGoal?.fat || 70}g`}
                />
            </div>

            {/* AI Toolbar (Strategy Header) */}
            <div className="flex flex-col flex-wrap md:flex-row justify-between gap-4 py-2 border-b border-surface-border pb-6 mb-6">
                <div className="flex gap-2">
                    <button
                        onClick={handleCloneLastWeek}
                        className="bg-surface-dark border border-surface-border text-white px-4 py-2 rounded-lg font-bold text-sm hover:bg-surface-border/50 transition-colors flex items-center gap-2"
                        title="Clone Previous Week"
                    >
                        <span className="material-symbols-outlined">history</span>
                        Clone Last Week
                    </button>
                    {/* Placeholder for future features */}
                    <button
                        onClick={() => setSettingsOpen(true)}
                        className="p-2 bg-surface-dark border border-surface-border text-text-secondary hover:text-white rounded-lg transition-all"
                        title="Preferences"
                        aria-label="Plan preferences"
                    >
                        <span className="material-symbols-outlined">tune</span>
                    </button>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                    <button
                        onClick={() => setIncludeSmoothie(!includeSmoothie)}
                        className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-xs font-bold uppercase transition-all ${includeSmoothie ? 'bg-primary border-primary text-white shadow-lg shadow-primary/25' : 'bg-surface-dark border-surface-border text-text-secondary hover:text-white hover:border-text-secondary'}`}
                        title="Toggle Daily Smoothie"
                    >
                        <span className="material-symbols-outlined text-lg">{includeSmoothie ? 'check_circle' : 'blender'}</span>
                        Smoothie
                    </button>

                    <button
                        onClick={() => setIncludeTea(!includeTea)}
                        className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-xs font-bold uppercase transition-all ${includeTea ? 'bg-primary border-primary text-white shadow-lg shadow-primary/25' : 'bg-surface-dark border-surface-border text-text-secondary hover:text-white hover:border-text-secondary'}`}
                        title="Toggle Daily Tea"
                    >
                        <span className="material-symbols-outlined text-lg">{includeTea ? 'check_circle' : 'emoji_food_beverage'}</span>
                        Tea
                    </button>

                    <div className="flex items-center gap-0 bg-surface-dark rounded-lg border border-surface-border p-1">
                        <button
                            onClick={() => setBatchCookLunch(!batchCookLunch)}
                            className={`flex items-center gap-2 px-3 py-1.5 rounded-md text-xs font-bold uppercase transition-all ${batchCookLunch ? 'bg-primary text-white shadow-md' : 'text-text-secondary hover:text-white'}`}
                        >
                            <span className="material-symbols-outlined text-lg">{batchCookLunch ? 'lock' : 'lock_open'}</span>
                            Batch Cook
                        </button>
                        {batchCookLunch && (
                            <>
                                <div className="w-px h-4 bg-surface-border mx-2"></div>
                                <button
                                    onClick={() => setBatchTypeModalOpen(true)}
                                    className="text-primary hover:text-white transition-colors text-xs font-bold uppercase px-2"
                                    title="Pick specific batch recipe"
                                >
                                    Select Meal
                                </button>
                            </>
                        )}
                    </div>

                    <button
                        onClick={handlePlanWeekClick}
                        className="flex items-center justify-center gap-2 rounded-lg h-10 bg-primary text-white px-4 text-sm font-bold hover:bg-primary-hover transition-colors shadow-lg shadow-primary/20 group">
                        <span className="material-symbols-outlined text-lg">edit_calendar</span>
                        Plan Week
                    </button>

                    {/* Weekend Prompt Modal (Duplicate needed for non-empty state? No, handled by wrapper usually, but here we are inside render. Ideally move modal outside) */}
                    {/* Move Dialog to common area */}
                </div>
            </div>

            <PlanGenerationWizard
                isOpen={wizardOpen}
                onClose={handleCloseWizard}
                onGenerate={handleWizardGenerate}
                onEmpty={handleWizardEmpty}
                isGenerating={isGeneratingPlan}
            />

            {showWeekendPrompt && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm" onClick={() => setShowWeekendPrompt(false)}>
                    <div className="bg-surface-dark border border-surface-border rounded-xl p-6 w-full max-w-md shadow-2xl animate-in fade-in zoom-in duration-200" onClick={(e) => e.stopPropagation()}>
                        <h3 className="text-xl font-bold text-white mb-2">Weekend Detected!</h3>
                        <p className="text-text-secondary mb-6">It looks like the week is almost over. Which week do you want to plan for?</p>
                        <div className="flex flex-col gap-3">
                            <button
                                onClick={() => {
                                    setShowWeekendPrompt(false);
                                    setWizardOpen(true);
                                }}
                                className="p-3 rounded-lg border border-surface-border hover:bg-white/5 text-left flex items-center gap-3 transition-colors"
                            >
                                <span className="material-symbols-outlined text-primary">today</span>
                                <div>
                                    <span className="block font-bold text-white">Continue with This Week</span>
                                    <span className="text-xs text-text-secondary">Plan for the remaining days</span>
                                </div>
                            </button>
                            <button
                                onClick={() => {
                                    setShowWeekendPrompt(false);
                                    const nextWeek = new Date(viewDate);
                                    nextWeek.setDate(viewDate.getDate() + 7);
                                    setViewDate(nextWeek);
                                    setTimeout(() => setWizardOpen(true), 100);
                                }}
                                className="p-3 rounded-lg bg-primary hover:bg-primary-hover text-left flex items-center gap-3 transition-colors shadow-lg shadow-primary/20"
                            >
                                <span className="material-symbols-outlined text-white">next_week</span>
                                <div>
                                    <span className="block font-bold text-white">Plan Next Week</span>
                                    <span className="text-xs text-white/80">Start fresh from Monday</span>
                                </div>
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Weekly Meal Horizontal Scroll */}
            <div className="overflow-x-auto pb-6">
                <div className="min-w-[1200px] xl:min-w-0 grid grid-cols-7 gap-4">
                    {displayPlan.days.map((day, index) => (
                        <DayColumn
                            key={day.date}
                            day={day}
                            dayIndex={index}
                            dailyTargets={goalOn(userSettings, displayPlan, day) || { calories: 2000, protein: 150, carbs: 200, fat: 70 }}
                            includeSmoothie={includeSmoothie}
                            includeTea={includeTea}
                            onMealClick={handleMealClick}
                            onAddMeal={handleOpenPicker}
                            onToggleStatus={(type) => handleToggleMealStatus(index, type)}
                            onOpenGapSolver={() => handleOpenGapSolver(index)}
                        />
                    ))}
                </div>
            </div>

            {/* Plan Analysis Footer */}
            {planAnalysis && (
                <div className="mt-8 p-6 rounded-xl bg-gradient-to-r from-surface-dark to-background-dark border border-surface-border flex flex-col md:flex-row items-center justify-between gap-6">
                    <div className="flex items-start gap-4">
                        <div className="p-3 bg-primary/10 rounded-full text-primary">
                            <span className="material-symbols-outlined text-2xl">psychology</span>
                        </div>
                        <div>
                            <h4 className="text-lg font-bold text-white">Plan Analysis</h4>
                            <p className="text-xs text-text-secondary">Average per day with meals ({macroTotals.dayCount} {macroTotals.dayCount === 1 ? 'day' : 'days'})</p>
                            <p className="text-sm text-text-secondary max-w-2xl mt-1">
                                This plan creates a <span className="text-primary font-bold">{planAnalysis.diffLabel}</span>. {planAnalysis.message}
                            </p>
                        </div>
                    </div>
                    <div className="flex gap-4">
                        <div className="text-center">
                            <p className="text-xs text-text-secondary uppercase font-bold">Diversity Score</p>
                            <p className="text-xl font-black text-white">{planAnalysis.diversityScore}<span className="text-xs text-primary">%</span></p>
                        </div>
                        <div className="w-px bg-surface-border" />
                        <div className="text-center">
                            <p className="text-xs text-text-secondary uppercase font-bold">Adherence Est.</p>
                            <p className="text-xl font-black text-white">{planAnalysis.adherenceEst}</p>
                        </div>
                    </div>
                </div>
            )}


            {/* Recipe Detail Modal */}
            {selectedRecipe && !showGuidedCooking && (
                <RecipeDetail
                    key={selectedRecipe.id}
                    recipe={selectedRecipe}
                    plannedMeals={cookingServings === undefined || batchBehavior(selectedRecipe) !== 'scales'
                        ? recipePlannedMeals : undefined}
                    plannedWeekStart={displayPlan.weekStart}
                    initialPortions={selectedRecipe.card ? cookingServings : undefined}
                    onClose={() => {
                        recipeRequestRef.current += 1;
                        setSelectedRecipe(null);
                        setCookingServings(undefined);
                    }}
                    onStartCooking={servings => { setCookingServings(servings); setShowGuidedCooking(true); }}
                />
            )}

            {/* Guided Cooking Mode */}
            {showGuidedCooking && selectedRecipe && (
                <GuidedCooking
                    recipe={selectedRecipe}
                    servings={cookingServings}
                    plannedMeals={recipePlannedMeals}
                    plannedWeekStart={displayPlan.weekStart}
                    onExit={() => setShowGuidedCooking(false)}
                />
            )}

            {/* Plan Settings Modal */}
            <PlanSettingsModal
                isOpen={settingsOpen}
                onClose={() => setSettingsOpen(false)}
                currentTargets={(displayPlan && goalOn(userSettings, displayPlan, displayPlan.days.at(-1) ?? { date: displayPlan.weekStart })) || { calories: 2000, protein: 150, carbs: 200, fat: 70 }}
                onSave={handleSettingsSave}
            />

            {/* Gap Solver Modal */}
            {gapSolverData && displayPlan?.days[gapSolverData.dayIndex] && (
                <GapSolverModal
                    isOpen={gapSolverOpen}
                    onClose={() => setGapSolverOpen(false)}
                    dayName={gapSolverData.dayName}
                    target={goalOn(userSettings, displayPlan, displayPlan.days[gapSolverData.dayIndex]) || { calories: 2000, protein: 150, carbs: 200, fat: 70 }}
                    current={gapSolverData.current}
                    recipes={userRecipes}
                    loading={loadingUserRecipes}
                    error={userRecipesError}
                    onRetry={() => { void ensureUserRecipes({ forceRefresh: true }); }}
                    onSelectRecipe={handleGapRecipeSelect}
                />
            )}

            {/* Batch Cooking Type Selection Modal */}
            {batchTypeModalOpen && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm" onClick={() => setBatchTypeModalOpen(false)}>
                    <div className="bg-surface-dark border border-surface-border rounded-xl p-6 w-full max-w-sm shadow-2xl animate-in fade-in zoom-in duration-200" onClick={(e) => e.stopPropagation()}>
                        <h3 className="text-xl font-bold text-white mb-4">Batch Cook Which Meal?</h3>
                        <div className="flex flex-col gap-2">
                            {(['breakfast', 'lunch', 'dinner', 'snack'] as const).map((type) => (
                                <button
                                    key={type}
                                    onClick={() => {
                                        setBatchMealType(type);
                                        setBatchTypeModalOpen(false);
                                        setBatchPickerOpen(true);
                                    }}
                                    className="p-3 rounded-lg border border-surface-border hover:bg-primary/20 hover:border-primary text-left flex items-center gap-3 transition-colors group"
                                >
                                    <span className="material-symbols-outlined text-text-secondary group-hover:text-primary">
                                        {type === 'breakfast' ? 'bakery_dining' : type === 'lunch' ? 'soup_kitchen' : type === 'dinner' ? 'dinner_dining' : 'cookie'}
                                    </span>
                                    <span className="font-bold text-white capitalize">{type}</span>
                                </button>
                            ))}
                        </div>
                    </div>
                </div>
            )}

            {/* Batch Recipe Picker */}
            <RecipePicker
                isOpen={batchPickerOpen}
                onClose={() => setBatchPickerOpen(false)}
                onSelect={handleBatchSelect}
                title={`Select Batch ${batchMealType.charAt(0).toUpperCase() + batchMealType.slice(1)} for the Week`}
                filterMealType={batchMealType}
                hideBase
            />

            {/* Plan Wizard (for Regenerate from toolbar) - REMOVED DUPLICATE */}

            {/* Recipe Picker Modal */}
            <RecipePicker
                isOpen={pickerOpen}
                onClose={() => setPickerOpen(false)}
                onSelect={handleRecipeSelect}
                title={activeSlot ? `Select ${activeSlot.type.charAt(0).toUpperCase() + activeSlot.type.slice(1)}` : 'Select Meal'}
                filterMealType={activeSlot ? toRecipeMealType(activeSlot.type) : undefined}
            />
        </div>
    );
}

/**
 * B4, B5: the Planner's bars (the unsaved-draft bar and the message bar) sit in
 * the page flow, at the top of the Planner, and stay under the app's top bar
 * while the page scrolls. One box holds both, so neither covers the other.
 * z-30 is above the meal cards' tick buttons (z-20) and below the phone menu
 * (z-40) and every dialog and the recipe page (z-50 and up).
 */
const PLANNER_BARS = 'sticky top-0 z-30 mb-4 flex flex-col gap-2';

/**
 * The message bar is drawn before the header on an empty week and in the Day
 * and Month views, and not while a week loads. One key keeps the header the
 * same element through these views. Without it React builds a new header each
 * time a week loads, and the arrow that was pressed loses the keyboard focus.
 */
const PLANNER_HEADER = 'planner-header';

function PlannerNoticeBanner({ notice, onDismiss }: {
    notice: Exclude<PlannerNotice, null>;
    onDismiss: () => void;
}) {
    const toneClasses = {
        success: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-100',
        error: 'border-red-400/40 bg-red-500/15 text-red-100',
        info: 'border-primary/40 bg-primary/15 text-purple-100'
    }[notice.tone];
    const iconName = {
        success: 'check_circle',
        error: 'error',
        info: 'info'
    }[notice.tone];

    return (
        <div
            role="alert"
            className={`flex items-start gap-3 rounded-xl border px-4 py-3 shadow-2xl backdrop-blur ${toneClasses}`}
        >
            <span className="material-symbols-outlined mt-0.5 text-xl" aria-hidden="true">{iconName}</span>
            <p className="flex-1 text-sm font-semibold leading-6">{notice.message}</p>
            <button
                type="button"
                onClick={onDismiss}
                aria-label="Dismiss meal planner message"
                className="rounded-lg p-1 text-current opacity-80 transition hover:bg-white/10 hover:opacity-100"
            >
                <span className="material-symbols-outlined text-lg" aria-hidden="true">close</span>
            </button>
        </div>
    );
}

// Header Component
function PlannerHeader({ viewMode, setViewMode, viewDate, onNavigate }: {
    viewMode: 'day' | 'week' | 'month';
    setViewMode: (m: 'day' | 'week' | 'month') => void;
    viewDate: Date;
    onNavigate: (dir: 'prev' | 'next' | 'today') => void;
}) {
    const onThisWeek = getWeekStartKey(viewDate) === getWeekStartKey();
    return (
        <div className="flex flex-col flex-wrap md:flex-row justify-between items-center gap-4 mb-8">
            {/* View Tabs */}
            <div className="flex p-1 bg-surface-dark border border-surface-border rounded-lg">
                {(['day', 'week', 'month'] as const).map((mode) => (
                    <button
                        key={mode}
                        type="button"
                        aria-pressed={viewMode === mode}
                        onClick={() => setViewMode(mode)}
                        className={`px-4 py-2 rounded-md text-sm font-bold capitalize transition-all ${viewMode === mode
                            ? 'bg-primary text-white shadow-sm'
                            : 'text-text-secondary hover:text-white'
                            }`}
                    >
                        {mode}
                    </button>
                ))}
            </div>

            {/* Navigation. R9: "This week" sits under the week box at every width, one tap back from any other week. */}
            <div className="flex flex-col items-center gap-2 md:items-end">
                <div className="flex items-center gap-4 bg-surface-dark p-2 rounded-xl border border-surface-border">
                    <button
                        type="button"
                        aria-label="Previous week"
                        onClick={() => onNavigate('prev')}
                        className="p-2 hover:bg-white/5 rounded-lg text-text-secondary hover:text-white transition-colors"
                    >
                        <span className="material-symbols-outlined">chevron_left</span>
                    </button>

                    <div className="text-center min-w-[150px]">
                        <span className="block text-sm font-bold text-white">
                            Week of {viewDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                        </span>
                        <span className="text-xs text-text-secondary">
                            {new Date(viewDate.getTime() + 6 * 24 * 60 * 60 * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                        </span>
                    </div>

                    <button
                        type="button"
                        aria-label="Next week"
                        onClick={() => onNavigate('next')}
                        className="p-2 hover:bg-white/5 rounded-lg text-text-secondary hover:text-white transition-colors"
                    >
                        <span className="material-symbols-outlined">chevron_right</span>
                    </button>
                </div>
                {!onThisWeek && (
                    <button
                        type="button"
                        onClick={() => onNavigate('today')}
                        className="h-10 rounded-lg border border-surface-border bg-surface-dark px-4 text-sm font-bold text-white hover:bg-surface-border transition-colors"
                    >
                        This week
                    </button>
                )}
            </div>
        </div>
    );
}

// Macro Card Component
function MacroCard({ label, value, unit, current, icon, color, status }: {
    label: string;
    value: number;
    unit: string;
    current: number;
    icon: string;
    color: string;
    status?: string;
}) {
    const isOver = current > value;
    const progress = Math.min(100, Math.round((current / value) * 100));

    const getColorClass = () => {
        if (isOver) return 'bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.4)]';

        switch (color) {
            case 'primary': return 'bg-primary';
            case 'yellow-400': return 'bg-yellow-400';
            case 'blue-400': return 'bg-blue-400';
            default: return 'bg-primary';
        }
    };

    return (
        <div className={`relative overflow-hidden flex flex-col gap-1 rounded-xl p-5 bg-surface-dark border transition-colors group ${isOver ? 'border-red-500/30 hover:border-red-500' : 'border-surface-border hover:border-primary/50'}`}>
            <div className={`absolute top-0 right-0 p-3 transition-opacity ${isOver ? 'opacity-20' : 'opacity-10 group-hover:opacity-20'}`}>
                <span className={`material-symbols-outlined text-4xl ${isOver ? 'text-red-500' : 'text-primary'}`}>{isOver ? 'warning' : icon}</span>
            </div>
            <p className="pr-8 text-text-secondary text-sm font-medium uppercase tracking-wide">{label}</p>
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <div className="flex min-w-0 max-w-full flex-wrap items-baseline gap-1">
                    <span className={`text-2xl font-bold ${isOver ? 'text-red-400' : 'text-white'}`}>{Math.round(current)}</span>
                    <span className="text-lg text-text-secondary font-semibold">/</span>
                    <div className="flex items-center gap-1">
                        <span className="text-text-secondary text-lg font-bold">{value}</span>
                        <span className="material-symbols-outlined text-[10px] text-text-secondary/50" title="Strictly Enforced">lock</span>
                    </div>
                </div>
                <span className="text-xs text-text-secondary">{unit}</span>
            </div>
            <div className="w-full bg-surface-border h-1.5 rounded-full mt-2">
                <div className={`${getColorClass()} h-1.5 rounded-full transition-all duration-300`} style={{ width: `${progress}%` }} />
            </div>
            <p className={`text-xs mt-1 font-medium ${isOver ? 'text-red-400' : 'text-text-secondary'}`}>
                {status || (isOver ? `${Math.round(current - value)}${unit} Over Limit` : `${progress}% of target`)}
            </p>
        </div>
    );
}

// Day Column Component
function DayColumn({ day, dayIndex, dailyTargets, onMealClick, onAddMeal, onToggleStatus, includeSmoothie, includeTea, onOpenGapSolver }: {
    day: { date: string; dayName: string; totalCalories: number; meals: MealPlanMeal[] };
    dayIndex: number;
    dailyTargets: { calories: number; protein: number; carbs: number; fat: number };
    onMealClick: (meal: MealPlanMeal) => void;
    onAddMeal: (dayIndex: number, type: MealPlanMeal['type'], mealId?: string) => void;
    onToggleStatus: (mealId: string) => void;
    includeSmoothie?: boolean;
    includeTea?: boolean;
    onOpenGapSolver?: () => void;
}) {
    const { calories: targetCalories, protein: targetProtein, carbs: targetCarbs, fat: targetFat } = dailyTargets;

    // Calculate daily totals
    const totalProtein = day.meals.reduce((sum, m) => sum + (m.protein || 0), 0);
    const totalCarbs = day.meals.reduce((sum, m) => sum + (m.carbs || 0), 0);
    const totalFat = day.meals.reduce((sum, m) => sum + (m.fat || 0), 0);

    const breakfast = day.meals.find(m => m.type === 'breakfast');
    const smoothie = day.meals.find(m => m.type === 'smoothie');
    const lunch = day.meals.find(m => m.type === 'lunch');
    const tea = day.meals.find(m => m.type === 'tea');
    const dinner = day.meals.find(m => m.type === 'dinner');
    const snacks = day.meals.filter(m => m.type === 'snack');
    // N14, N11: a day that shows only one drink gives it the whole row.
    const showTea = !!tea || !!includeTea;
    const showSmoothie = !!smoothie || !!includeSmoothie;

    // Real adherence calculation
    const caloriePercent = Math.round((day.totalCalories / targetCalories) * 100);

    // Check Macro deviations (>20% variance is noteworthy)
    const pVar = targetProtein > 0 ? (totalProtein - targetProtein) / targetProtein : 0;
    const cVar = targetCarbs > 0 ? (totalCarbs - targetCarbs) / targetCarbs : 0;
    const fVar = targetFat > 0 ? (totalFat - targetFat) / targetFat : 0;

    let barColor = 'bg-primary';
    let label = 'On Track';

    // Status Logic
    if (caloriePercent >= 90 && caloriePercent <= 110) {
        barColor = 'bg-green-500 shadow-[0_0_10px_rgba(34,197,94,0.3)]';
        label = 'Perfect';
    } else if (caloriePercent >= 80 && caloriePercent <= 120) {
        barColor = 'bg-yellow-500';
        label = 'Good';
    } else {
        barColor = 'bg-red-500';
        label = caloriePercent < 80 ? 'Low' : 'Over';
    }

    // Override label if meaningful macro deviation exists while calories are roughly OK
    if (label === 'Good' || label === 'Perfect') {
        if (pVar < -0.2) { label = 'Low Protein'; barColor = 'bg-orange-400'; }
        else if (fVar > 0.25) { label = 'High Fat'; barColor = 'bg-orange-400'; }
        else if (cVar > 0.25) { label = 'High Carbs'; barColor = 'bg-yellow-400'; }
    }

    return (
        <div data-testid={`day-${day.date}`} className="flex flex-col gap-4">
            {/* Day Header */}
            <div className="px-1">
                <p className="text-xs font-bold uppercase tracking-widest text-text-secondary mb-1">{day.dayName}</p>
                <div className="flex justify-between items-center mb-2">
                    <h3 className="text-lg font-bold text-white">{formatDateKey(day.date, { month: 'short', day: 'numeric' }, 'en-US')}</h3>
                    {onOpenGapSolver && (
                        <button
                            onClick={onOpenGapSolver}
                            aria-label={`Show suggestions for ${day.dayName}`}
                            title="Magic Suggest: Fill daily gap"
                            className="p-1 rounded-lg hover:bg-purple-500/10 text-purple-400 hover:text-purple-300 transition-colors"
                        >
                            <span className="material-symbols-outlined text-xl">auto_fix_high</span>
                        </button>
                    )}
                </div>

                {/* Adherence Bar */}
                <div className="space-y-1 group relative">
                    <div className="flex justify-between text-[10px] font-bold uppercase text-text-secondary">
                        <span className={label === 'Perfect' ? 'text-green-400' : label.includes('High') || label.includes('Low') || label === 'Over' ? 'text-orange-400' : ''}>{label}</span>
                        <span className="text-white">{Math.round(day.totalCalories)} / {targetCalories}</span>
                    </div>
                    <div className="h-1.5 w-full bg-surface-dark border border-surface-border rounded-full overflow-hidden">
                        <div className={`h-full transition-all duration-500 ${barColor}`} style={{ width: `${Math.min(100, caloriePercent)}%` }}></div>
                    </div>

                    {/* Tooltip on Hover */}
                    <div className="absolute top-8 left-0 w-full bg-background-dark/95 backdrop-blur border border-surface-border p-2 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity z-50 pointer-events-none shadow-xl">
                        <div className="grid grid-cols-3 gap-2 text-[10px] text-center">
                            <div>
                                <span className="block text-text-secondary">Prot</span>
                                <span className={pVar < -0.15 ? 'text-red-400' : 'text-white'}>{Math.round(totalProtein)}/{targetProtein}</span>
                            </div>
                            <div>
                                <span className="block text-text-secondary">Carb</span>
                                <span className={cVar > 0.2 ? 'text-yellow-400' : 'text-white'}>{Math.round(totalCarbs)}/{targetCarbs}</span>
                            </div>
                            <div>
                                <span className="block text-text-secondary">Fat</span>
                                <span className={fVar > 0.2 ? 'text-red-400' : 'text-white'}>{Math.round(totalFat)}/{targetFat}</span>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* Meal Cards */}
            <div className="space-y-4">
                {/* Beverage Row (Tea & Smoothie) */}
                {(includeTea || includeSmoothie || tea || smoothie) && (
                    <div className={`grid gap-3 ${showTea && showSmoothie ? 'grid-cols-2' : 'grid-cols-1'}`}>
                        <div className={showTea ? 'flex flex-col gap-2' : 'hidden'}>
                            {(tea || includeTea) && (
                                tea ? (
                                    <MealCard
                                        meal={tea}
                                        dayDate={day.date}
                                        onClick={() => onMealClick(tea)}
                                        onSwap={() => onAddMeal(dayIndex, 'tea', tea.id)}
                                        onToggle={() => onToggleStatus(tea.id)}
                                    />
                                ) : (
                                    <EmptySlotButton type="Tea" onClick={() => onAddMeal(dayIndex, 'tea')} />
                                )
                            )}
                        </div>
                        <div className={showSmoothie ? 'flex flex-col gap-2' : 'hidden'}>
                            {(smoothie || includeSmoothie) && (
                                smoothie ? (
                                    <MealCard
                                        meal={smoothie}
                                        dayDate={day.date}
                                        onClick={() => onMealClick(smoothie)}
                                        onSwap={() => onAddMeal(dayIndex, 'smoothie', smoothie.id)}
                                        onToggle={() => onToggleStatus(smoothie.id)}
                                    />
                                ) : (
                                    <EmptySlotButton type="Smoothie" onClick={() => onAddMeal(dayIndex, 'smoothie')} />
                                )
                            )}
                        </div>
                    </div>
                )}

                {breakfast ? (
                    <MealCard
                        meal={breakfast}
                        dayDate={day.date}
                        onClick={() => onMealClick(breakfast)}
                        onSwap={() => onAddMeal(dayIndex, 'breakfast', breakfast.id)}
                        onToggle={() => onToggleStatus(breakfast.id)}
                    />
                ) : (
                    <EmptySlotButton type="Breakfast" onClick={() => onAddMeal(dayIndex, 'breakfast')} />
                )}

                {lunch ? (
                    <MealCard
                        meal={lunch}
                        dayDate={day.date}
                        onClick={() => onMealClick(lunch)}
                        onSwap={() => onAddMeal(dayIndex, 'lunch', lunch.id)}
                        onToggle={() => onToggleStatus(lunch.id)}
                    />
                ) : (
                    <EmptySlotButton type="Lunch" onClick={() => onAddMeal(dayIndex, 'lunch')} />
                )}

                {dinner ? (
                    <MealCard
                        meal={dinner}
                        dayDate={day.date}
                        onClick={() => onMealClick(dinner)}
                        onSwap={() => onAddMeal(dayIndex, 'dinner', dinner.id)}
                        onToggle={() => onToggleStatus(dinner.id)}
                    />
                ) : (
                    <EmptySlotButton type="Dinner" onClick={() => onAddMeal(dayIndex, 'dinner')} />
                )}

                {/* Snacks - Dynamic List */}
                {snacks.map((snack, i) => (
                    <SnackCard
                        key={snack.id || i}
                        meal={snack}
                        dayDate={day.date}
                        onToggle={() => onToggleStatus(snack.id)}
                        // For SnackCard we might need onSwap too if we want to replace
                        onSwap={() => onAddMeal(dayIndex, 'snack', snack.id)}
                    />
                ))}

                {/* Always show Add Snack button to allow multiple */}
                <EmptySlotButton type="Snack" onClick={() => onAddMeal(dayIndex, 'snack')} />
            </div>
        </div>
    );
}

function EmptySlotButton({ type, onClick }: { type: string, onClick: () => void }) {
    return (
        <div onClick={onClick} className="h-24 border border-dashed border-surface-border rounded-xl bg-surface-dark/30 flex flex-col items-center justify-center gap-2 p-4 text-center hover:border-primary/50 transition-colors cursor-pointer group">
            <span className="material-symbols-outlined text-text-secondary group-hover:text-primary">add_circle</span>
            <p className="text-[10px] xl:text-[9px] 2xl:text-[10px] font-bold uppercase text-text-secondary">Add {type}</p>
        </div>
    );
}

// Meal Card Component (Compact Version)
function MealCard({ meal, dayDate, onClick, onSwap, onToggle }: {
    meal: MealPlanMeal;
    dayDate: string;
    onClick?: () => void;
    onSwap?: () => void;
    onToggle?: () => void;
}) {
    const mealLabel = meal.type.charAt(0).toUpperCase() + meal.type.slice(1);
    const isEaten = meal.isEaten || false;
    const note = freezeNote(dayDate, meal.cookDate);

    // AUD-118: six Unsplash stock photos used to stand in for meals with no
    // image of their own. Replaced with a tint generated from the meal's macros.
    const fallbackTint = recipeTint(meal, meal.name || meal.type);

    return (
        <div onClick={onClick} className={`bg-white dark:bg-white/5 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden shadow-sm hover:shadow-md transition-all group relative cursor-pointer ${isEaten ? 'opacity-60 grayscale-[0.5]' : ''}`}>

            {/* Check overlay - Top Left */}
            <div className={`absolute top-1 left-1 z-20 transition-opacity ${isEaten ? 'opacity-100' : '[@media(hover:hover)]:opacity-0 group-hover:opacity-100'}`}>
                <button
                    type="button"
                    aria-pressed={isEaten}
                    aria-label={`${isEaten ? 'Mark as not eaten' : 'Mark as eaten'}: ${meal.name}`}
                    onClick={(e) => { e.stopPropagation(); onToggle?.(); }}
                    className={`rounded-full p-0.5 shadow-sm transition-all ${isEaten ? 'bg-green-500 text-white' : 'bg-black/40 text-white hover:bg-white hover:text-green-500'}`}
                >
                    <span className="material-symbols-outlined text-xs font-bold">{isEaten ? 'check' : 'check_circle'}</span>
                </button>
            </div>

            {/* Compact Image */}
            <RecipeImage imageUrl={meal.imageUrl} probe>
                {(displayImage) => (
                    <div
                        className="h-14 w-full bg-cover bg-center relative flex items-center justify-center"
                        style={displayImage
                            ? { backgroundImage: `url(${displayImage})` }
                            : { backgroundImage: fallbackTint.background, filter: fallbackTint.filter }}
                    >
                        {!displayImage && (
                            <span className="absolute text-2xl font-black text-white/20 select-none">
                                {recipeInitial(meal.name || meal.type)}
                            </span>
                        )}
                        {isEaten && <div className="absolute inset-0 bg-black/20" />}
                    </div>
                )}
            </RecipeImage>

            <div className="p-2">
                <p className="text-[9px] font-bold uppercase text-primary">{mealLabel}</p>
                <h4 className={`text-xs font-bold truncate text-white ${isEaten ? 'line-through decoration-white/50' : ''}`}>{meal.name}</h4>
                <div className="flex items-center gap-2 xl:flex-wrap xl:gap-y-0 text-[9px] font-medium text-text-secondary mt-0.5">
                    <span className="flex items-center gap-0.5"><span className="w-1 h-1 rounded-full bg-primary"></span>{meal.calories} kcal</span>
                    <span>P: {meal.protein}g</span>
                </div>
                {note && <p className="mt-1 text-[10px] text-text-secondary">{note}</p>}
            </div>

            {/* Quick Actions overlay on hover */}
            <div className="absolute top-1 right-1 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 transition-opacity z-10">
                <button
                    onClick={(e) => { e.stopPropagation(); onSwap?.(); }}
                    aria-label={`Swap ${meal.name}`}
                    className="bg-black/50 backdrop-blur text-white p-0.5 rounded hover:bg-primary hover:text-black transition-colors"
                >
                    <span className="material-symbols-outlined text-xs">autorenew</span>
                </button>
            </div>
        </div>
    );
}

// Snack Card Component
function SnackCard({ meal, dayDate, onToggle, onSwap }: {
    meal: MealPlanMeal;
    dayDate: string;
    onToggle?: () => void;
    onSwap?: () => void;
}) {
    const isEaten = meal.isEaten || false;
    const note = freezeNote(dayDate, meal.cookDate);
    return (
        <div
            onClick={(e) => { e.stopPropagation(); onSwap?.(); }}
            className={`bg-surface-dark rounded-xl p-3 border hover:border-primary/50 transition-all shadow-sm group cursor-pointer relative ${isEaten ? 'border-primary/30 opacity-60' : 'border-surface-border'}`}>
            <div className="absolute top-2 right-2 z-20">
                <button
                    type="button"
                    aria-pressed={isEaten}
                    aria-label={`${isEaten ? 'Mark as not eaten' : 'Mark as eaten'}: ${meal.name}`}
                    onClick={(e) => { e.stopPropagation(); onToggle?.(); }}
                    className={`rounded-full p-0.5 transition-all ${isEaten ? 'text-green-500' : 'text-text-secondary/20 [@media(hover:none)]:text-text-secondary hover:text-primary [@media(hover:hover)]:opacity-0 group-hover:opacity-100'}`}
                >
                    <span className="material-symbols-outlined text-lg">{isEaten ? 'check_circle' : 'circle'}</span>
                </button>
            </div>
            <div className="flex justify-between items-start mb-2">
                <div>
                    <span className="text-xs font-bold text-text-secondary uppercase tracking-wider">Snack</span>
                    <p className={`text-white font-semibold text-sm ${isEaten ? 'line-through text-white/50' : ''}`}>{meal.name}</p>
                </div>
                <span className={`material-symbols-outlined text-lg ${isEaten ? 'opacity-0' : 'text-text-secondary [@media(hover:none)]:opacity-0'}`}>local_drink</span>
            </div>
            <p className="text-xs text-text-secondary">{meal.protein}g Protein • {meal.calories} kcal</p>
            {note && <p className="mt-1 text-xs text-text-secondary">{note}</p>}
        </div>
    );
}
