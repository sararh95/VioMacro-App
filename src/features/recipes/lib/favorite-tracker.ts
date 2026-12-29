/**
 * Ordered per-recipe optimistic favorite tracker (same fold-in-order invariant
 * as `createOptimisticSaves`). Preserves the last server-confirmed value across
 * rapid multi-click sequences and out-of-order rejections, and overlays pending
 * optimistic toggles onto background cache/server refreshes without losing them.
 */
export function createFavoriteTracker() {
    type PendingWrite = { next: boolean; accepted: boolean | null };
    type RecipeQueue = { confirmed: boolean; writes: PendingWrite[] };

    const queues = new Map<string, RecipeQueue>();
    const listeners = new Set<() => void>();

    function notify(): void {
        for (const listener of [...listeners]) {
            try {
                listener();
            } catch (error) {
                console.error('Favorite tracker subscriber failed:', error);
            }
        }
    }

    function computeValue(queue: RecipeQueue): boolean {
        return queue.writes.reduce(
            (current, write) => (write.accepted === false ? current : write.next),
            queue.confirmed,
        );
    }

    function start(
        recipeId: string,
        currentValue: boolean,
        nextValue: boolean,
    ): { value: boolean; settle: (accepted: boolean) => boolean } {
        let queue = queues.get(recipeId);
        if (!queue) {
            queue = { confirmed: currentValue, writes: [] };
            queues.set(recipeId, queue);
        }
        const write: PendingWrite = { next: nextValue, accepted: null };
        queue.writes.push(write);
        const targetQueue = queue;

        return {
            value: computeValue(targetQueue),
            settle(accepted: boolean): boolean {
                write.accepted = accepted;
                while (targetQueue.writes.length > 0 && targetQueue.writes[0].accepted !== null) {
                    const first = targetQueue.writes.shift()!;
                    if (first.accepted) {
                        targetQueue.confirmed = first.next;
                    }
                }
                const next = computeValue(targetQueue);
                if (targetQueue.writes.length === 0 && queues.get(recipeId) === targetQueue) {
                    queues.delete(recipeId);
                }
                notify();
                return next;
            },
        };
    }

    function apply<T extends { id?: string; isFavorite?: boolean }>(recipes: T[]): T[] {
        if (queues.size === 0) return recipes;
        return recipes.map((recipe) => {
            if (!recipe.id) return recipe;
            const queue = queues.get(recipe.id);
            return queue ? { ...recipe, isFavorite: computeValue(queue) } : recipe;
        });
    }

    function subscribe(listener: () => void): () => void {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    }

    function clear(): void {
        queues.clear();
    }

    return { start, apply, subscribe, clear };
}
