import { Switch, type SwitchProps } from '@headlessui/react'
import clsx from 'clsx'
import { forwardRef, type AriaAttributes, type ComponentPropsWithoutRef } from 'react'

// Headless UI owns these attributes. Apply explicit references after its context values.
const SwitchElement = forwardRef<
    HTMLButtonElement,
    ComponentPropsWithoutRef<'button'> & { labelledBy?: string; describedBy?: string }
>(({ labelledBy, describedBy, ...props }, ref) => (
    <button
        {...props}
        ref={ref}
        aria-labelledby={labelledBy ?? props['aria-labelledby']}
        aria-describedby={describedBy ?? props['aria-describedby']}
    />
))

SwitchElement.displayName = 'SwitchElement'

export type SwitchButtonProps = Omit<SwitchProps, 'as' | 'checked' | 'children' | 'className'> &
    Pick<AriaAttributes, 'aria-labelledby' | 'aria-describedby'> & {
        /** Pass with onChange to control the switch from its parent. */
        isChecked?: boolean
        className?: string
    }

export const SwitchButton = forwardRef<HTMLButtonElement, SwitchButtonProps>(
    (
        {
            isChecked,
            defaultChecked = true,
            className,
            'aria-labelledby': labelledBy,
            'aria-describedby': describedBy,
            ...props
        },
        ref,
    ) => (
        <Switch
            {...props}
            as={SwitchElement}
            labelledBy={labelledBy}
            describedBy={describedBy}
            ref={ref}
            checked={isChecked}
            defaultChecked={defaultChecked}
            className={clsx(
                'lhdui',
                'lhd:group lhd:focusable lhd:relative lhd:inline-flex lhd:h-8 lhd:w-13 lhd:min-w-13 lhd:items-center lhd:rounded-full lhd:bg-switch lhd:transition-colors lhd:duration-200 lhd:ease-in-out lhd:data-checked:bg-switch-on lhd:enabled:cursor-pointer lhd:disabled:cursor-not-allowed lhd:disabled:opacity-50',
                className,
            )}
        >
            <span
                aria-hidden="true"
                className="lhd:inline-block lhd:h-6 lhd:w-6 lhd:translate-x-1 lhd:rounded-full lhd:bg-ut-white lhd:transition-transform lhd:duration-200 lhd:ease-in-out lhd:group-data-checked:translate-x-6"
            />
        </Switch>
    ),
)

SwitchButton.displayName = 'SwitchButton'

export default SwitchButton
