import type { Recipe, RecipeCard } from '../recipeService';

const cardText = 'whitespace-pre-wrap text-gray-700 [overflow-wrap:anywhere] dark:text-gray-300';
const sectionHeading = 'border-b border-gray-100 pb-4 text-2xl font-bold text-black dark:border-gray-800 dark:text-white';

export function RecipeCardSummary({ card, servings, mealType, tags }: {
    card: RecipeCard;
    servings?: number;
    mealType?: Recipe['mealType'];
    tags?: Recipe['tags'];
}) {
    const servingsChanged = servings !== undefined && Number.isFinite(card.servings) && servings !== card.servings;
    return (
        <>
            {card.headnote && <p className={`${cardText} leading-relaxed`}>{card.headnote}</p>}
            {(servings !== undefined || card.servingNote) && (
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                    {servings !== undefined && <span className="font-bold text-black dark:text-white">{servings} servings</span>}
                    {card.servingNote && <p className={cardText}>{card.servingNote}</p>}
                </div>
            )}
            {servingsChanged && <p className={`${cardText} text-sm`}>Changed in the app. The card says {card.servings} servings.</p>}
            {mealType && (
                <dl className="flex flex-wrap items-baseline gap-x-2 text-sm text-gray-700 dark:text-gray-300">
                    <dt className="font-semibold">Meal type</dt>
                    <dd className="capitalize">{mealType}</dd>
                </dl>
            )}
            {!!tags?.length && (
                <ul aria-label="Recipe tags" className="flex flex-wrap gap-2">
                    {tags.map((tag, index) => (
                        <li key={index} className="rounded-full border border-gray-200 px-3 py-1 text-sm text-gray-700 [overflow-wrap:anywhere] dark:border-gray-700 dark:text-gray-300">{tag}</li>
                    ))}
                </ul>
            )}
        </>
    );
}

const timeFields = [
    ['prepMinutes', 'Prep'],
    ['cookMinutes', 'Cook'],
    ['restMinutes', 'Rest'],
    ['totalMinutes', 'Total'],
    ['activeMinutes', 'Active'],
    ['firstServingMinutes', 'First serving'],
] as const;

export function RecipeCardTimes({ times, cookTime }: { times: RecipeCard['times']; cookTime: number }) {
    const durations = timeFields
        .map(([key, label]) => ({ key, label, minutes: key === 'cookMinutes' ? cookTime : times?.[key] }))
        .filter(({ minutes }) => Number.isFinite(minutes));
    const { summary, note, timesAreEstimates, includesMarinating, cookMinutes } = times ?? {};
    const cookTimeChanged = Number.isFinite(cookMinutes) && Number.isFinite(cookTime) && cookMinutes !== cookTime;
    if (!(durations.length || summary || note || timesAreEstimates || includesMarinating)) return null;

    return (
        <section className="space-y-3 text-sm text-black dark:text-white">
            <h3 className={sectionHeading}>Times</h3>
            {durations.length > 0 && (
                <dl className="flex flex-wrap gap-x-6 gap-y-2">
                    {durations.map(({ key, label, minutes }) => (
                        <div key={key} className="flex items-baseline gap-2">
                            <dt className="font-semibold">{label}</dt>
                            <dd>{minutes} min</dd>
                        </div>
                    ))}
                </dl>
            )}
            {cookTimeChanged && (
                <p className={cardText}>Cook time changed in the app. The card says {cookMinutes} min; the other times are the card's.</p>
            )}
            {summary && <p className={cardText}>{summary}</p>}
            {note && <p className={cardText}>{note}</p>}
            {timesAreEstimates && <p className={cardText}>Times are estimates</p>}
            {includesMarinating && <p className={cardText}>Includes marinating</p>}
        </section>
    );
}

export function RecipeCardNotes({ card }: { card: RecipeCard }) {
    const sections = [
        { heading: 'Do ahead', lines: card.doAhead },
        { heading: "Cook's notes", lines: card.notes?.tips },
        { heading: 'Why it works', lines: card.notes?.whyItWorks },
        { heading: 'Storing and reheating', lines: card.notes?.storage },
        { heading: 'Safe kitchen', lines: card.notes?.safety },
    ];

    return sections.map(({ heading, lines }) => lines?.length ? (
        <section key={heading} className="space-y-4">
            <h3 className={sectionHeading}>{heading}</h3>
            <ul className={`list-disc space-y-2 pl-5 ${cardText}`}>
                {lines.map((line, index) => <li key={index}>{line}</li>)}
            </ul>
        </section>
    ) : null);
}

export function RecipeCardNutrition({ card, recipe }: { card: RecipeCard; recipe: Recipe }) {
    const nutrition = card.nutritionPerServing;
    const appNutrients = [
        { key: 'calories', label: 'Calories', value: recipe.calories, unit: 'kcal' },
        { key: 'protein', label: 'Protein', value: recipe.protein, unit: 'g' },
        { key: 'carbs', label: 'Carbs', value: recipe.carbs, unit: 'g' },
        { key: 'fat', label: 'Fat', value: recipe.fat, unit: 'g' },
    ] as const;
    const nutrients = [
        ...appNutrients,
        { key: 'fiber', label: 'Fiber', value: nutrition?.fiber, unit: 'g' },
        { key: 'sugars', label: 'Sugars', value: nutrition?.sugars, unit: 'g' },
        { key: 'saturatedFat', label: 'Saturated fat', value: nutrition?.saturatedFat, unit: 'g' },
        { key: 'sodium', label: 'Sodium', value: nutrition?.sodium, unit: 'mg' },
    ] as const;
    const changedNutrients = nutrition ? appNutrients.filter(({ key, value }) => value !== nutrition[key]) : [];
    const cardAmounts = changedNutrients.map(({ key, label, unit }) => {
        const value = nutrition?.[key];
        const amount = Number.isFinite(value)
            ? `${nutrition?.atLeast?.includes(key) ? 'at least ' : ''}${value} ${unit}`
            : 'not known yet';
        return changedNutrients.length === 1 ? amount : `${amount} for ${label.toLowerCase()}`;
    });

    return (
        <section className="space-y-4 rounded-xl border border-gray-100 bg-white p-5 text-black dark:border-gray-800 dark:bg-gray-900 dark:text-white sm:p-8">
            <h3 className={`${sectionHeading} whitespace-pre-wrap [overflow-wrap:anywhere]`}>{card.nutritionHeading || 'Per serving'}</h3>
            <dl data-testid="recipe-card-nutrition" className="grid grid-cols-2 gap-x-4 gap-y-5 md:grid-cols-4">
                {nutrients.map(({ key, label, value, unit }) => (
                    <div key={key}>
                        <dt className="text-sm font-semibold">{label}</dt>
                        <dd className="text-sm text-gray-700 dark:text-gray-300">
                            {Number.isFinite(value)
                                ? `${nutrition?.[key] === value && nutrition?.atLeast?.includes(key) ? 'at least ' : ''}${value} ${unit}`
                                : 'not known yet'}
                        </dd>
                    </div>
                ))}
            </dl>
            {changedNutrients.length > 0 && (
                <p className={cardText}>
                    Changed in the app: {changedNutrients.map(({ label }) => label).join(', ')}. The card says {new Intl.ListFormat('en').format(cardAmounts)}. The notes below are about the card's numbers.
                </p>
            )}
            {nutrition?.sureness && <p className={cardText}>{nutrition.sureness}</p>}
            {card.notes?.nutrition && <p className={cardText}>{card.notes.nutrition}</p>}
        </section>
    );
}
