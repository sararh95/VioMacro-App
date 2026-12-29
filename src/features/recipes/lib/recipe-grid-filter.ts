import type { Recipe } from '../recipeService';

export const RECIPE_ASSET_CACHE_CONTROL = 'private, max-age=3600';

export function buildRecipeAssetMetadata(file: Pick<File, 'type'>): { contentType?: string; cacheControl: string } {
    const contentType = file.type?.trim();
    return contentType
        ? { contentType, cacheControl: RECIPE_ASSET_CACHE_CONTROL }
        : { cacheControl: RECIPE_ASSET_CACHE_CONTROL };
}

export interface LibraryFilterOptions {
    aiResults: Recipe[] | null;
    searchTerm: string;
    activeFilters: readonly string[];
    activeTab: string;
    selectedFolder: string | null;
}

export interface PickerFilterOptions {
    isOpen: boolean;
    searchTerm: string;
    filterMealType?: string;
    hideBase?: boolean;
}

export function countRecipesByFolder(recipes: readonly Recipe[]): ReadonlyMap<string, number> {
    const counts = new Map<string, number>();
    for (const recipe of recipes) {
        for (const folderId of new Set(recipe.folders ?? [])) {
            counts.set(folderId, (counts.get(folderId) ?? 0) + 1);
        }
    }
    return counts;
}

export function filterLibraryRecipes(
    recipes: readonly Recipe[],
    { aiResults, searchTerm, activeFilters, activeTab, selectedFolder }: LibraryFilterOptions,
): Recipe[] {
    if (aiResults) {
        const byId = new Map<string, Recipe>();
        for (const recipe of recipes) {
            if (recipe.id) byId.set(recipe.id, recipe);
        }
        return aiResults.map((result) => (result.id ? (byId.get(result.id) ?? result) : result));
    }

    const normalizedSearch = searchTerm.toLowerCase();
    return recipes.filter((recipe) => {
        const matchesSearch = recipe.title.toLowerCase().includes(normalizedSearch);
        if (!matchesSearch) return false;

        const matchesTab =
            activeTab === 'all' ? true :
                activeTab === 'favorites' ? Boolean(recipe.isFavorite) :
                    activeTab === 'my-creations' ? recipe.source === 'created' :
                        activeTab === 'imported' ? recipe.source === 'imported' :
                            activeTab === 'collections' && selectedFolder
                                ? (recipe.folders ?? []).includes(selectedFolder)
                                : true;
        if (!matchesTab) return false;

        if (activeFilters.length === 0) return true;

        const normalizedTags = (recipe.tags || []).map((tag) => tag.toLowerCase());
        const normalizedFolders = (recipe.folders || []).map((folder) => folder.toLowerCase());
        return activeFilters.every((filterId) => {
            switch (filterId) {
                case 'high-protein':
                    return normalizedTags.includes('high protein') || recipe.protein >= 20;
                case 'low-carb':
                    return normalizedTags.includes('low carb') || (recipe.carbs > 0 && recipe.carbs < 50);
                case 'under-30m':
                    return recipe.cookTime <= 30;
                case 'meal-prep':
                    return normalizedTags.includes('meal prep') || normalizedFolders.includes('meal-prep');
                default:
                    return true;
            }
        });
    });
}

export function filterPickerRecipes(
    recipes: readonly Recipe[],
    { isOpen, searchTerm, filterMealType, hideBase }: PickerFilterOptions,
): Recipe[] {
    if (!isOpen) return [];

    const normalizedSearch = searchTerm.toLowerCase();
    return recipes.filter((recipe) => {
        const matchesSearch = recipe.title.toLowerCase().includes(normalizedSearch);
        const matchesType = filterMealType ? recipe.mealType === filterMealType : true;
        return matchesSearch && matchesType && (!hideBase || recipe.card?.batchKind !== 'base');
    });
}
