import type { ComponentProps, ReactNode } from 'react';

/** One row to tick off while cooking. The tick lives on the open page only. */
export default function TickRow({ children, ...input }: { children: ReactNode } & Pick<ComponentProps<'input'>, 'checked' | 'onChange'>) {
    return (
        <label className="tick-row relative flex cursor-pointer items-start gap-3.5 px-4 py-3">
            <input type="checkbox" className="tick-circle" {...input} />
            <span className="min-w-0 whitespace-pre-wrap text-gray-700 [overflow-wrap:anywhere] dark:text-gray-200">{children}</span>
        </label>
    );
}
