export type PreloadIntent = 'active' | 'hover' | 'idle';

export interface PreloadOptions {
    intent?: PreloadIntent;
    saveData?: boolean;
}

type RouteLoader = () => Promise<unknown>;

function normalizePreloadPath(pathname: string): string {
    const clean = pathname.split(/[?#]/, 1)[0] || '/';
    if (clean === '/recipes/import') return '/recipes';
    return clean;
}

function isDataSaverEnabled(): boolean {
    if (typeof navigator === 'undefined') return false;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    return connection?.saveData === true;
}

/**
 * Deduplicated, failure-safe route preloader.
 *
 * `/settings` is deliberately NOT registered for preloading: lazy-load error
 * recovery tests intercept the first Settings chunk request after clicking the
 * Settings link, and preloading it early would defeat that coverage.
 */
export function createRoutePreloader(loaders: Record<string, RouteLoader>) {
    const started = new Set<string>();

    function preload(pathname: string, options: PreloadOptions = {}): boolean {
        const key = normalizePreloadPath(pathname);
        if (key === '/settings') return false;

        const loader = loaders[key];
        if (!loader) return false;

        const intent = options.intent ?? 'hover';
        const saveData = options.saveData ?? isDataSaverEnabled();
        if (saveData && intent !== 'active') return false;

        if (started.has(key)) return false;
        started.add(key);

        try {
            void Promise.resolve(loader()).catch(() => {
                // Allow a later navigation click or hover to retry if this preload failed.
                started.delete(key);
            });
        } catch {
            started.delete(key);
        }

        return true;
    }

    return { preload };
}

export const routeImports = {
    dashboard: () => import('../features/dashboard/Dashboard'),
    recipes: () => import('../features/recipes/RecipeLibrary'),
    plan: () => import('../features/meal-planning/MealPlanner'),
    grocery: () => import('../features/groceries/ShoppingList'),
    pantry: () => import('../features/pantry/Pantry'),
    progress: () => import('../features/progress/History'),
    settings: () => import('../features/settings/Settings'),
    screenMap: () => import('../dev/ScreenMap'),
} as const;

const defaultPreloader = createRoutePreloader({
    '/': routeImports.dashboard,
    '/plan': routeImports.plan,
    '/recipes': routeImports.recipes,
    '/grocery': routeImports.grocery,
    '/pantry': routeImports.pantry,
    '/progress': routeImports.progress,
});

export function preloadRoute(pathname: string, options?: PreloadOptions): boolean {
    return defaultPreloader.preload(pathname, options);
}
