type RouteLoader = () => Promise<unknown>;

export function normalizePreloadPath(pathname: string): string {
    const raw = (pathname.split(/[?#]/, 1)[0] || '/').toLowerCase();
    let end = raw.length;
    while (end > 1 && raw.charCodeAt(end - 1) === 47) {
        end -= 1;
    }
    return end === raw.length ? raw : raw.slice(0, end);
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

const activeRouteImports: Record<string, RouteLoader> = {
    '/': routeImports.dashboard,
    '/plan': routeImports.plan,
    '/recipes': routeImports.recipes,
    '/recipes/import': routeImports.recipes,
    '/grocery': routeImports.grocery,
    '/pantry': routeImports.pantry,
    '/progress': routeImports.progress,
};

/**
 * Overlap the active protected route's chunk download with initial saved-data
 * loading (`SavedDataGate`).
 *
 * Call ONLY for the route already being opened — never speculatively on hover,
 * focus, or touch. A failed dynamic `import()` can stay cached in Chromium's
 * document module map until the tab reloads, so speculative imports could break
 * navigation after a brief connection drop.
 *
 * `/settings` is deliberately omitted: lazy-load error recovery tests intercept
 * the first Settings chunk request after clicking the Settings link.
 */
export function preloadActiveRoute(
    pathname: string,
    imports: Record<string, RouteLoader> = activeRouteImports,
): boolean {
    const key = normalizePreloadPath(pathname);
    if (key === '/settings') return false;

    const loader = imports[key];
    if (!loader) return false;

    try {
        void Promise.resolve(loader()).catch(() => {
            // React.lazy and ErrorBoundary own reporting if the active route load fails.
        });
        return true;
    } catch {
        return false;
    }
}
