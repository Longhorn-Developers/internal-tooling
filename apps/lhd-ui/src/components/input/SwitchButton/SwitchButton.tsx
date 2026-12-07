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
                'group focusable relative inline-flex h-8 w-13 min-w-13 items-center rounded-full bg-switch transition-colors duration-200 ease-in-out data-checked:bg-switch-on enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-50',
                className,
            )}
        >
            <span
                aria-hidden="true"
                className="inline-block h-6 w-6 translate-x-1 rounded-full bg-ut-white transition-transform duration-200 ease-in-out group-data-checked:translate-x-6"
            />
        </Switch>
    ),
)

SwitchButton.displayName = 'SwitchButton'

export default SwitchButton
