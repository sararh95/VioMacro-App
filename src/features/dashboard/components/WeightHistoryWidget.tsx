import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '../../../app/providers/auth-context'; // Fixed import path
import { getWeightHistory, type WeightLog } from '../../../services/userService';
import { useAppStore } from '../../../app/providers/store';
import { weightSuffix } from '../../../shared/units';

const WeightChart = lazy(() => import('./WeightChart'));

// Chromium retains a failed module URL in the document's module map until a
// fresh document loads, so in-place dynamic import retries cannot recover.
// Check that the app origin is reachable first so reloading while still offline
// does not replace a working Dashboard with the browser's offline page.
async function isAppOriginReachable(signal: AbortSignal): Promise<boolean> {
    try {
        const response = await fetch('/', { cache: 'no-store', signal });
        return response.ok;
    } catch {
        return false;
    }
}

function ChartLoadError() {
    const [status, setStatus] = useState<'idle' | 'checking' | 'unreachable'>('idle');
    const mountedRef = useRef(true);
    const probeControllerRef = useRef<AbortController | null>(null);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            probeControllerRef.current?.abort();
            probeControllerRef.current = null;
        };
    }, []);

    const handleReload = async () => {
        probeControllerRef.current?.abort();
        const controller = new AbortController();
        probeControllerRef.current = controller;
        const timeoutId = window.setTimeout(() => controller.abort(), 8000);

        setStatus('checking');
        try {
            const reachable = await isAppOriginReachable(controller.signal);
            if (!mountedRef.current || probeControllerRef.current !== controller) {
                return;
            }
            if (controller.signal.aborted || !reachable) {
                setStatus('unreachable');
                return;
            }
            // Restore idle before requesting reload so dismissing a beforeunload
            // prompt never leaves the recovery button permanently disabled.
            setStatus('idle');
            window.location.reload();
        } finally {
            window.clearTimeout(timeoutId);
            if (probeControllerRef.current === controller) {
                probeControllerRef.current = null;
            }
        }
    };

    return (
        <div role="alert" className="h-full flex flex-col items-center justify-center gap-2 rounded-lg border border-surface-border/60 bg-background-dark/40 px-4 text-center">
            <p className="text-sm text-text-secondary">
                {status === 'unreachable'
                    ? 'Still no connection. Try again in a moment.'
                    : 'Weight chart could not load right now.'}
            </p>
            <button
                type="button"
                disabled={status === 'checking'}
                onClick={() => void handleReload()}
                className="rounded-lg bg-primary/20 px-3 py-1.5 text-xs font-bold text-primary hover:bg-primary/30 transition-colors disabled:opacity-60"
            >
                {status === 'checking' ? 'Checking...' : 'Reload page'}
            </button>
        </div>
    );
}

interface ChartErrorBoundaryProps {
    children: ReactNode;
}

interface ChartErrorBoundaryState {
    hasError: boolean;
}

class ChartErrorBoundary extends Component<ChartErrorBoundaryProps, ChartErrorBoundaryState> {
    state: ChartErrorBoundaryState = { hasError: false };

    static getDerivedStateFromError(): ChartErrorBoundaryState {
        return { hasError: true };
    }

    override render() {
        if (this.state.hasError) {
            return <ChartLoadError />;
        }
        return this.props.children;
    }
}

interface WeightHistoryWidgetProps {
    onLogWeight?: () => void;
    refreshTrigger?: number;
    data?: WeightLog[];
}

export default function WeightHistoryWidget({ onLogWeight, refreshTrigger = 0, data }: WeightHistoryWidgetProps) {
    const { user } = useAuth();
    // AUD-122: weights are stored in the unit the user chose, so the label is
    // all that changes here. Never hardcode "lbs" -- metric is the default.
    const { userSettings } = useAppStore();
    const weightUnitLabel = weightSuffix(userSettings?.measurementUnit ?? 'metric');
    const [internalHistory, setInternalHistory] = useState<WeightLog[]>([]);
    const [internalLoading, setInternalLoading] = useState(!data);
    const chartContainerRef = useRef<HTMLDivElement | null>(null);
    const [chartWidth, setChartWidth] = useState(0);

    // A day can hold only water or sleep. Such a day breaks the line and the trend.
    const history = useMemo(
        () => (data || internalHistory).filter(log => typeof log.weight === 'number'),
        [data, internalHistory],
    );
    const loading = data ? false : user ? internalLoading : false;

    useEffect(() => {
        if (data) {
            return;
        }

        if (!user) {
            console.log('WeightHistoryWidget: No user found');
            return;
        }

        // AUD-050 / AUD-015: see Dashboard. A weight history that lands after a
        // user switch is one account's body data on another account's screen.
        let cancelled = false;

        getWeightHistory(user.uid)
            .then(history => {
                if (cancelled) return;
                // Date keys sort correctly as strings, and this avoids parsing entirely.
                const sorted = [...history].sort((a, b) => a.date.localeCompare(b.date));
                setInternalHistory(sorted);
            })
            .catch(err => {
                if (cancelled) return;
                console.error('WeightHistoryWidget: Error fetching history', err);
            })
            .finally(() => {
                if (!cancelled) setInternalLoading(false);
            });

        return () => { cancelled = true; };
    }, [user, refreshTrigger, data]);

    useEffect(() => {
        const container = chartContainerRef.current;
        if (!container) return;

        const updateChartWidth = () => {
            setChartWidth(Math.max(0, Math.floor(container.getBoundingClientRect().width)));
        };

        updateChartWidth();
        const observer = new ResizeObserver(updateChartWidth);
        observer.observe(container);

        return () => observer.disconnect();
    }, []);

    if (loading) return <div className="h-64 animate-pulse bg-surface-dark/50 rounded-xl" />;

    // Calculate trend
    const latest = history[history.length - 1]?.weight;
    const previous = history[history.length - 2]?.weight;
    const trend = latest && previous ? latest - previous : 0;

    return (
        <div className="bg-surface-dark border border-surface-border p-6 rounded-xl min-w-0">
            <div className="flex justify-between items-start mb-6">
                <div>
                    <div className="flex items-center gap-2">
                        <h3 className="text-white text-lg font-bold">Weight History</h3>
                        {onLogWeight && (
                            <button
                                onClick={onLogWeight}
                                className="text-primary hover:text-white bg-primary/10 hover:bg-primary/20 p-1 rounded-lg transition-colors"
                                title="Log Weight"
                                aria-label="Log weight"
                            >
                                <span className="material-symbols-outlined text-sm">add</span>
                            </button>
                        )}
                    </div>
                    <p className="text-text-secondary text-sm">Last 90 Days</p>
                </div>
                {latest && (
                    <div className="text-right">
                        <p className="text-2xl font-black text-white">{latest} <span className="text-sm font-medium text-text-secondary">{weightUnitLabel}</span></p>
                        {trend !== 0 && (
                            <p className={`text-xs font-bold ${trend < 0 ? 'text-green-400' : 'text-rose-400'}`}>
                                {trend > 0 ? '+' : ''}{trend.toFixed(1)} {weightUnitLabel}
                            </p>
                        )}
                    </div>
                )}
            </div>

            <div ref={chartContainerRef} className="h-48 min-h-[192px] w-full min-w-0">
                {history.length > 0 && chartWidth > 0 ? (
                    <ChartErrorBoundary>
                        <Suspense
                            fallback={
                                <div className="h-full animate-pulse rounded-lg bg-background-dark/50" aria-label="Loading weight chart" />
                            }
                        >
                            <WeightChart data={history} width={chartWidth} />
                        </Suspense>
                    </ChartErrorBoundary>
                ) : history.length > 0 ? (
                    <div className="h-full animate-pulse rounded-lg bg-background-dark/50" aria-label="Loading weight chart" />
                ) : (
                    <div className="h-full flex flex-col items-center justify-center text-text-secondary">
                        <span className="material-symbols-outlined text-4xl mb-2 opacity-50">monitor_weight</span>
                        <p className="text-sm">No weight logs yet.</p>
                    </div>
                )}
            </div>
        </div>
    );
}
