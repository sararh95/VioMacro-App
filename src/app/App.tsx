import { lazy, Suspense, useEffect } from 'react'
import { BrowserRouter, Routes, Route, Navigate, Outlet, useLocation } from 'react-router-dom'
import AppLayout from './AppLayout'
import ErrorBoundary from './ErrorBoundary'
import { preloadActiveRoute, routeImports } from './route-loaders'

/**
 * AUD-109: the app shipped as one 1.24 MB chunk, so every visitor downloaded the
 * charting library and all eight pages before the login screen could render. On
 * a phone on mobile data that was the single biggest thing between tapping the
 * link and seeing anything.
 *
 * AuthPage stays a static import on purpose: it is the first thing a signed-out
 * visitor sees, so lazy-loading it would add a round trip to exactly the path
 * this is meant to shorten. Everything behind the sign-in gate loads on demand,
 * which is what moves Recharts off the login screen.
 *
 * AUD-130: this was tried once before and backed out, because the Meal Planner
 * opened its "Plan for Week of X?" modal on a 500 ms timer -- so an extra round
 * trip made that modal land mid-interaction and eat pointer events. That prompt
 * is now driven by the plan read finishing, and never fires once the user has
 * started doing something. The two changes only work together.
 */
import AuthPage from '../features/auth/AuthPage'

const Dashboard = lazy(routeImports.dashboard)
const RecipeLibrary = lazy(routeImports.recipes)
const MealPlanner = lazy(routeImports.plan)
const ShoppingList = lazy(routeImports.grocery)
const Pantry = lazy(routeImports.pantry)
const History = lazy(routeImports.progress)
const Settings = lazy(routeImports.settings)
const ScreenMap = lazy(routeImports.screenMap)
import { AuthProvider, useAuth } from './providers/auth-context'
import { AppProvider, useAppStore } from './providers/store'

/**
 * AUD-013b: AuthProvider used to render `{!loading && children}`, so nothing at
 * all mounted until auth resolved and this `loading` branch was unreachable dead
 * code. The provider now always renders its children, which makes this the real
 * owner of the loading UI -- and means /auth needs the same guard, or a signed-in
 * user reloading the page sees the login form flash before being redirected.
 */
function AuthGate() {
  const { loading } = useAuth();

  if (loading) return <AuthLoading />;

  return <AuthPage />;
}

function AuthLoading() {
  return (
    <div className="flex items-center justify-center py-20" aria-busy="true">
      <div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin"></div>
      <span className="sr-only">Checking your sign-in</span>
    </div>
  );
}

function Protected() {
  const { user, loading } = useAuth();

  if (loading) return <AuthLoading />;

  if (!user) return <Navigate to="/auth" replace />;

  return (
    <AppLayout>
      {/*
        * The boundary sits INSIDE AppLayout so the sidebar and header stay on
        * screen while a page chunk arrives. Wrapping the layout would blank the
        * whole shell on every navigation.
        */}
      <Suspense fallback={<AuthLoading />}>
        <SavedDataGate />
      </Suspense>
    </AppLayout>
  );
}

function SavedDataGate() {
  const { initializing, initError, retryInitialize } = useAuth();
  const { userSettings, settingsError, loading, retrySavedData, retrySettingsReconcile } = useAppStore();
  if (initializing || loading.initial) return (
    <div className="p-8 text-text-secondary" role="status">Loading your saved data…</div>
  );
  if (userSettings) {
    // Keep <Outlet /> in a stable React tree position whether the recovery
    // banner is visible or hidden so route-local form drafts never remount.
    return (
      <>
        {settingsError && (
          <div
            role="alert"
            className="mx-4 mt-4 flex flex-col gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-100 sm:flex-row sm:items-center sm:justify-between"
          >
            <span>{settingsError}</span>
            <button
              type="button"
              onClick={() => retrySettingsReconcile()}
              className="self-start rounded-lg bg-amber-500/20 px-3 py-2 text-xs font-bold text-amber-50 transition-colors hover:bg-amber-500/30 sm:self-auto"
            >
              Retry Settings Sync
            </button>
          </div>
        )}
        <Outlet />
      </>
    );
  }
  return (
    <div className="p-8 space-y-4">
      <p role="alert" className="text-white">We could not load your saved settings. Retry to continue with your account.</p>
      <button
        onClick={() => {
          if (initError) void retryInitialize({ blockOutlet: true });
          retrySavedData();
        }}
        className="rounded-lg bg-primary px-5 py-3 font-bold text-white"
      >
        Retry Saved Data
      </button>
    </div>
  );
}

function AppRoutes() {
  const showInternalRoutes = import.meta.env.DEV || import.meta.env.VITE_ENABLE_INTERNAL_QA_ROUTES === 'true';
  const { user } = useAuth();
  const location = useLocation();

  // Overlap the active protected route's chunk download with initial user/settings
  // loading instead of waiting for SavedDataGate to mount <Outlet />.
  useEffect(() => {
    if (!user) return;
    preloadActiveRoute(location.pathname);
  }, [user, location.pathname]);

  return (
    <Routes>
      <Route path="/auth" element={<AuthGate />} />

      <Route element={<Protected />}>
        <Route path="/" element={<Dashboard />} />
        <Route path="/plan" element={<MealPlanner />} />
        <Route path="/grocery" element={<ShoppingList />} />
        <Route path="/recipes" element={<RecipeLibrary />} />
        <Route path="/recipes/import" element={<RecipeLibrary initialAction="import" />} />
        <Route path="/pantry" element={<Pantry />} />
        <Route path="/progress" element={<History />} />
        <Route path="/settings" element={<Settings />} />
        {showInternalRoutes && <Route path="/dev/map" element={<ScreenMap />} />}
      </Route>

      {/* Fallback */}
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function App() {
  return (
    <AuthProvider>
      <AppProvider>
        <BrowserRouter>
          <ErrorBoundary>
            <AppRoutes />
          </ErrorBoundary>
        </BrowserRouter>
      </AppProvider>
    </AuthProvider>
  )
}

export default App
