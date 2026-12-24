// Decoupled to prevent circular dependencies
import { useMemo, type ReactNode } from 'react';
import { markStepText, numberWithUnit } from './step-marks';

interface IngredientStub {
    item: string;
    display?: string;
}

interface SmartTextProps {
    text: string;
    ingredients?: IngredientStub[];
    amounts?: boolean;
    className?: string;
}

const icons = {
    time: 'M9 2h6M12 9v4l3 2M20 13a8 8 0 1 1-16 0 8 8 0 0 1 16 0z',
    temp: 'M14 14V5a2 2 0 0 0-4 0v9a4 4 0 1 0 4 0z',
};

function MarkIcon({ type }: { type: keyof typeof icons }) {
    return (
        <svg aria-hidden="true" viewBox="0 0 24 24" className="mr-0.5 inline size-[0.95em] align-[-0.12em]" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d={icons[type]} />
        </svg>
    );
}

/** Keeps a number on one line with its unit, and the icon on one line with the first word. */
function Together({ content, icon }: { content: string; icon?: ReactNode }) {
    return content.split(numberWithUnit)
        .flatMap((piece, i) => i % 2 ? piece : piece.split(/(\s+)/))
        .filter(Boolean)
        .map((piece, i) => piece.trim() ? <span key={i} className="whitespace-nowrap">{i === 0 && icon}{piece}</span> : piece);
}

const markStyles = {
    temp: 'font-bold text-orange-700 dark:text-[#FDA172]',
    time: 'font-bold text-amber-700 dark:text-amber-400',
    amount: 'font-bold text-violet-700 dark:text-[#C4B5FD]',
    metric: 'text-gray-500 dark:text-[#B5AFC6]',
};

export function SmartText({ text, ingredients = [], amounts = false, className = '' }: SmartTextProps) {
    const marks = useMemo(
        () => markStepText(text, { amounts, ingredients: ingredients.map(({ item }) => item) }),
        [text, ingredients, amounts],
    );

    return (
        <span className={className}>
            {marks.map(({ type, content }, i) => {
                switch (type) {
                    case 'temp':
                    case 'time':
                        return <span key={i} className={markStyles[type]}><Together content={content} icon={<MarkIcon type={type} />} /></span>;
                    case 'amount':
                    case 'metric':
                        return <span key={i} className={markStyles[type]}><Together content={content} /></span>;
                    case 'ingredient': {
                        const matchedIng = ingredients.find(ing => ing.item?.trim().toLowerCase() === content.toLowerCase());
                        const tooltip = matchedIng?.display || content;

                        return (
                            <span
                                key={i}
                                className="font-bold text-primary dark:text-[#13ec5b] border-b border-primary/20 cursor-help relative group/tooltip"
                            >
                                {content}
                                <span aria-hidden="true" className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1 px-2 py-1 bg-black/80 text-white text-xs rounded opacity-0 group-hover/tooltip:opacity-100 transition-opacity whitespace-nowrap pointer-events-none z-50">
                                    {tooltip}
                                </span>
                            </span>
                        );
                    }
                    default:
                        return <span key={i}>{content}</span>;
                }
            })}
        </span>
    );
}
