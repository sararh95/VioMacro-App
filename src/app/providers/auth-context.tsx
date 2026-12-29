import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
    type User,
    onAuthStateChanged,
    signInWithPopup,
    GoogleAuthProvider,
    signOut,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    updateProfile
} from 'firebase/auth';
import { auth } from '../../services/firebase/firebase';
import { initializeUser } from '../../services/userService';
import { clearStartupUserRead } from '../../services/lib/startup-user-read';
import { clearAllRecipeCaches } from '../../features/recipes/lib/recipe-cache-registry';

interface AuthContextType {
    user: User | null;
    loading: boolean;
    /** True while `initializeUser` is finishing account setup for the signed-in user (AUD-010). */
    initializing: boolean;
    /** AUD-012: set when account setup failed, so the app can say so. */
    initError: string | null;
    /** Bumped whenever `retryInitialize` succeeds so `AppProvider` reconciles settings. */
    initRecoveryVersion: number;
    retryInitialize: (options?: { blockOutlet?: boolean }) => Promise<void>;
    signInWithGoogle: () => Promise<void>;
    signInWithEmail: (email: string, pass: string) => Promise<void>;
    registerWithEmail: (email: string, pass: string) => Promise<void>;
    logout: () => Promise<void>;
    updateUserProfile: (profile: { displayName?: string; photoURL?: string }) => Promise<void>;
    /** AUD-011: bumped on a profile edit so consumers re-render without losing the User instance. */
    profileVersion: number;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);
    const [initializing, setInitializing] = useState(false);
    const [initError, setInitError] = useState<string | null>(null);
    const [initRecoveryVersion, setInitRecoveryVersion] = useState(0);
    const authSeqRef = useRef(0);
    const initOpSeqRef = useRef(0);
    const inFlightInitRef = useRef<{ seq: number; uid: string; opSeq: number; promise: Promise<void> } | null>(null);
    /**
     * AUD-011: `setUser({ ...auth.currentUser })` used to force a re-render after
     * a profile edit. The Firebase `User` is a class instance, so object spread
     * copies own enumerable properties only and silently drops every prototype
     * method -- `getIdToken`, `reload`, `delete`, `toJSON`. What landed in state
     * was a lookalike that would crash the first time anything needed a fresh ID
     * token.
     *
     * The real instance is kept, and this counter provides the re-render.
     */
    const [profileVersion, setProfileVersion] = useState(0);

    const runAccountInitialization = useCallback((
        targetUser: User,
        startSeq: number,
        options: { blockOutlet: boolean; failureMessage: string; isRetry?: boolean },
    ): Promise<void> => {
        const targetUid = targetUser.uid;
        if (options.blockOutlet) {
            setInitializing(true);
        }

        // Coordinate initial auth setup, SavedDataGate "Retry Saved Data", and
        // AppLayout "Retry setup" through one account-scoped operation so
        // overlapping clicks can never supersede ownership and strand `initializing`.
        const active = inFlightInitRef.current;
        if (active && active.seq === startSeq && active.uid === targetUid) {
            return active.promise;
        }

        const opSeq = ++initOpSeqRef.current;
        const promise = (async () => {
            try {
                await initializeUser(targetUid, targetUser.email);
                if (authSeqRef.current === startSeq && initOpSeqRef.current === opSeq) {
                    setInitError(null);
                    if (options.isRetry) {
                        setInitRecoveryVersion((version) => version + 1);
                    }
                }
            } catch (error) {
                console.error('Error initializing user:', error);
                if (authSeqRef.current === startSeq && initOpSeqRef.current === opSeq) {
                    setInitError(options.failureMessage);
                }
            } finally {
                if (inFlightInitRef.current?.opSeq === opSeq) {
                    inFlightInitRef.current = null;
                }
                if (authSeqRef.current === startSeq && initOpSeqRef.current === opSeq) {
                    setInitializing(false);
                }
            }
        })();

        inFlightInitRef.current = { seq: startSeq, uid: targetUid, opSeq, promise };
        return promise;
    }, []);

    useEffect(() => {
        let lastUid: string | null = null;
        const unsubscribe = onAuthStateChanged(auth, async (user) => {
            const seq = ++authSeqRef.current;
            inFlightInitRef.current = null;
            const nextUid = user?.uid ?? null;
            if (nextUid !== lastUid) {
                clearAllRecipeCaches();
                clearStartupUserRead();
                lastUid = nextUid;
            }
            setUser(user);
            // Auth identity is now known; unlock the shell so SavedDataGate can
            // display "Loading your saved data…" and active-route preloading can
            // overlap Firestore reads, while `initializing` keeps <Outlet /> gated
            // until initializeUser settles (preserving AUD-010).
            setLoading(false);

            if (user) {
                await runAccountInitialization(user, seq, {
                    blockOutlet: true,
                    // AUD-012: surface failed account setup so the user knows to retry.
                    failureMessage: 'We could not finish setting up your account. Some settings may not save until you retry.',
                });
            } else {
                initOpSeqRef.current += 1;
                setInitializing(false);
                setInitError(null);
            }
        });
        return () => {
            authSeqRef.current += 1;
            initOpSeqRef.current += 1;
            inFlightInitRef.current = null;
            unsubscribe();
        };
    }, [runAccountInitialization]);

    // AUD-013: these were rebuilt on every render, and so was the context value
    // below, so every useAuth() consumer re-rendered whenever this provider did.
    const signInWithGoogle = useCallback(async () => {
        const provider = new GoogleAuthProvider();
        await signInWithPopup(auth, provider);
    }, []);

    const signInWithEmail = useCallback(async (email: string, pass: string) => {
        await signInWithEmailAndPassword(auth, email, pass);
    }, []);

    const registerWithEmail = useCallback(async (email: string, pass: string) => {
        await createUserWithEmailAndPassword(auth, email, pass);
    }, []);

    const retryInitialize = useCallback(async (options?: { blockOutlet?: boolean }) => {
        const current = auth.currentUser;
        if (!current) return;
        await runAccountInitialization(current, authSeqRef.current, {
            blockOutlet: options?.blockOutlet === true,
            failureMessage: 'Setup is still failing. Check your connection and try again.',
            isRetry: true,
        });
    }, [runAccountInitialization]);

    const logout = useCallback(async () => {
        await signOut(auth);
    }, []);

    const updateUserProfile = useCallback(async (profile: { displayName?: string; photoURL?: string }) => {
        if (!auth.currentUser) return;
        await updateProfile(auth.currentUser, profile);
        await auth.currentUser.reload();
        // AUD-011: keep the real User instance, and re-render via the counter.
        setUser(auth.currentUser);
        setProfileVersion((version) => version + 1);
    }, []);

    const value = useMemo(() => ({
        user,
        loading,
        initializing,
        initError,
        initRecoveryVersion,
        retryInitialize,
        signInWithGoogle,
        signInWithEmail,
        registerWithEmail,
        logout,
        updateUserProfile,
        // Not part of the public contract; it exists so a profile edit still
        // produces a new context value even though `user` is the same instance.
        profileVersion,
    }), [
        user,
        loading,
        initializing,
        initError,
        initRecoveryVersion,
        profileVersion,
        retryInitialize,
        signInWithGoogle,
        signInWithEmail,
        registerWithEmail,
        logout,
        updateUserProfile,
    ]);

    /**
     * AUD-013b: this used to render `{!loading && children}`, which made the
     * `if (loading)` branch in App.tsx unreachable dead code -- two owners for
     * one loading state, and the one that actually ran could not show a spinner
     * inside the app shell.
     *
     * Children now always mount, and App.tsx owns the loading UI.
     */
    return (
        <AuthContext.Provider value={value}>
            {children}
        </AuthContext.Provider>
    );
}

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (!context) throw new Error('useAuth must be used within an AuthProvider');
    return context;
};
