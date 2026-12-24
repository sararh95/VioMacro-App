import { formatDateKey, getWeekStartKey } from '../../../shared/date-utils';
import type { Recipe, RecipeCard } from '../recipeService';
import { hasCardSizeNumber, needsCardSize } from './portions';

const cardText = 'whitespace-pre-wrap text-gray-700 [overflow-wrap:anywhere] dark:text-gray-300';
const sectionHeading = 'border-b border-gray-100 pb-4 text-2xl font-bold text-black dark:border-gray-800 dark:text-white';

function plannedWeekLabel(plannedWeekStart?: string) {
    if (!plannedWeekStart || plannedWeekStart === getWeekStartKey()) return 'this week';
    return 'for the week of ' + formatDateKey(plannedWeekStart, { month: 'short', day: 'numeric' }, 'en-US');
}

export function CardBatchNotice({ plannedMeals, plannedWeekStart, savedServings, className = '' }: {
    plannedMeals?: number;
    plannedWeekStart?: string;
    savedServings: number;
    className?: string;
}) {
    if (plannedMeals === undefined || plannedMeals <= savedServings) return null;
    const batches = Math.ceil(plannedMeals / savedServings);
    return (
        <p className={`${cardText} text-sm ${className}`}>
            {plannedMeals} meals of this recipe are planned {plannedWeekLabel(plannedWeekStart)}. It makes {savedServings} {savedServings === 1 ? 'serving' : 'servings'}: make it {batches} times.
        </p>
    );
}

export function CardPortionLimitNotice({ plannedMeals, plannedWeekStart, guided = false, className = '' }: {
    plannedMeals?: number;
    plannedWeekStart?: string;
    guided?: boolean;
    className?: string;
}) {
    return plannedMeals !== undefined && plannedMeals > 7 ? (
        <p className={`${cardText} text-sm ${className}`}>
            {plannedMeals} meals of this recipe are planned {plannedWeekLabel(plannedWeekStart)}. {guided ? 'Guided cooking' : 'The page'} shows 7 portions at most.
        </p>
    ) : null;
}

export function RecipeCardSummary({ card, description, servings, savedServings, originalSize, plannedMeals, plannedWeekStart, onPortionsChange, mealType, tags }: {
    card: RecipeCard;
    description?: string;
    servings: number;
    savedServings: number;
    originalSize?: number;
    plannedMeals?: number;
    plannedWeekStart?: string;
    onPortionsChange?: (servings: number) => void;
    mealType?: Recipe['mealType'];
    tags?: Recipe['tags'];
}) {
    const servingsChanged = originalSize !== undefined && savedServings !== originalSize;
    const hasNumberedWording = [
        card.headnote, card.description, description, card.servingNote, ...(card.doAhead ?? []),
        ...(card.notes?.tips ?? []), ...(card.notes?.whyItWorks ?? []),
        ...(card.notes?.storage ?? []), ...(card.notes?.safety ?? []),
        card.notes?.nutrition, card.nutritionPerServing?.sureness,
    ].some(line => line !== undefined && hasCardSizeNumber(line));
    const hasTimes = timeFields.some(([key]) => Number.isFinite(card.times?.[key])) || !!(card.times?.summary || card.times?.note);
    const portionButton = 'flex size-11 items-center justify-center rounded-full border border-gray-200 text-black hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-700 dark:text-white dark:hover:bg-gray-800';
    return (
        <>
            {card.headnote && <p className={`${cardText} leading-relaxed`}>{card.headnote}</p>}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <div className="flex items-center gap-3">
                    {onPortionsChange && (
                        <button type="button" className={portionButton} aria-label="Decrease servings" disabled={servings <= 1} onClick={() => onPortionsChange(servings - 1)}>-</button>
                    )}
                    <span className="font-bold text-black dark:text-white">{servings} {servings === 1 ? 'serving' : 'servings'}</span>
                    {onPortionsChange && (
                        <button type="button" className={portionButton} aria-label="Increase servings" disabled={servings >= 7} onClick={() => onPortionsChange(servings + 1)}>+</button>
                    )}
                </div>
                {card.servingNote && <p className={cardText}>{card.servingNote}</p>}
            </div>
            {servingsChanged && <p className={`${cardText} text-sm`}>Changed in the app. The card says {card.servings} servings.</p>}
            {servingsChanged && <p className={`${cardText} text-sm`}>Amounts scale from the {savedServings} servings saved in the app.</p>}
            {onPortionsChange ? (
                <CardPortionLimitNotice plannedMeals={plannedMeals} plannedWeekStart={plannedWeekStart} />
            ) : (
                <CardBatchNotice plannedMeals={plannedMeals} plannedWeekStart={plannedWeekStart} savedServings={savedServings} />
            )}
            {originalSize !== undefined && (hasNumberedWording || hasTimes) && (
                <p className={`${cardText} text-sm`}>The headnote, serving note, times and notes are written for {originalSize} portions.</p>
            )}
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

export function CardStepSize({ step, originalSize, className = '' }: { step?: string; originalSize?: number; className?: string }) {
    if (originalSize === undefined || !step || !needsCardSize(step)) return null;
    return <p className={`${cardText} text-sm ${className}`}>This step is written for {originalSize} portions</p>;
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
                    {durations.map(({ key, label, minutes }) => {
                        const noCooking = key === 'cookMinutes' && minutes === 0;
                        return (
                            <div key={key} className="flex items-baseline gap-2">
                                <dt className={noCooking ? 'sr-only' : 'font-semibold'}>{label}</dt>
                                <dd>{noCooking ? 'No cooking' : `${minutes} min`}</dd>
                            </div>
                        );
                    })}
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

function CardNoteSection({ heading, lines, originalSize }: { heading: string; lines?: readonly string[]; originalSize?: number }) {
    return lines?.length ? (
        <section className="space-y-4">
            <h3 className={sectionHeading}>{heading}</h3>
            {originalSize !== undefined && lines.some(hasCardSizeNumber) && (
                <p className={`${cardText} text-sm`}>These notes are written for {originalSize} portions.</p>
            )}
            <ul className={`list-disc space-y-2 pl-5 ${cardText}`}>
                {lines.map((line, index) => <li key={index}>{line}</li>)}
            </ul>
        </section>
    ) : null;
}

export function RecipeCardStorage({ card, originalSize }: { card: RecipeCard; originalSize?: number }) {
    return <CardNoteSection heading="Storing and reheating" lines={card.notes?.storage} originalSize={originalSize} />;
}

export function RecipeCardNotes({ card }: { card: RecipeCard }) {
    return (
        <>
            <CardNoteSection heading="Do ahead" lines={card.doAhead} />
            <CardNoteSection heading="Cook's notes" lines={card.notes?.tips} />
            <CardNoteSection heading="Why it works" lines={card.notes?.whyItWorks} />
            <RecipeCardStorage card={card} />
            <CardNoteSection heading="Safe kitchen" lines={card.notes?.safety} />
        </>
    );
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
