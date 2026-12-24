import { Fragment } from 'react';
import { SmartText } from '../../../shared/smart-text';
import type { StepLine } from '../step-lines';
import TickRow from './TickRow';

interface RecipeStepLinesProps {
    lines: StepLine[];
    ingredients?: { item: string; display: string }[];
    /** False when the amounts in the text belong to another number of portions. */
    amounts: boolean;
    isTicked?: (line: number) => boolean;
    onTick?: (line: number) => void;
}

export default function RecipeStepLines({ lines, ingredients, amounts, isTicked, onTick }: RecipeStepLinesProps) {
    return (
        <div data-testid="step-lines" className="flex flex-col divide-y divide-gray-200 text-[17px] leading-7 dark:divide-surface-border">
            {lines.map(({ text, gap }, index) => (
                <Fragment key={index}>
                    <TickRow checked={isTicked?.(index)} onChange={onTick && (() => onTick(index))}>
                        <SmartText text={text} ingredients={ingredients} amounts={amounts} />
                    </TickRow>
                    {/* Between two rows a browser drops plain white space only: a no-break space would leave an empty strip. */}
                    {gap.replace(/[^\S \t\r\n]/g, ' ')}
                </Fragment>
            ))}
        </div>
    );
}
