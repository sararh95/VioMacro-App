export type PreloadIntent = 'active' | 'hover' | 'idle';

export interface PreloadOptions {
    intent?: PreloadIntent;
    saveData?: boolean;
    online?: boolean;
}

type RouteLoader = () => Promise<unknown>;

export function normalizePreloadPath(pathname: string): string {
    const raw = (pathname.split(/[?#]/, 1)[0] || '/').toLowerCase();
    const clean = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
    if (clean === '/recipes/import') return '/recipes';
    return clean;
}

function isDataSaverEnabled(): boolean {
    if (typeof navigator === 'undefined') return false;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    return connection?.saveData === true;
}

function isBrowserOnline(): boolean {
    if (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean') return true;
    return navigator.onLine;
}

/**
 * Deduplicated, failure-safe route preloader.
 *
 * `/settings` is deliberately NOT preloaded: lazy-load error recovery tests
 * intercept the first Settings chunk request after clicking the Settings link,
 * and preloading it early would defeat that coverage.
 *
 * Speculative preloads (`hover` / `idle`) are skipped while offline or under
 * Data Saver so an offline hover never triggers a failing module fetch.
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
        const online = options.online ?? isBrowserOnline();
        if (intent !== 'active' && (saveData || !online)) return false;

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
