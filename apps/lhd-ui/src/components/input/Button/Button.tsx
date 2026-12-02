import clsx from 'clsx'
import React from 'react'
import Text from '../../typography/Text/Text'

const buttonColors = {
    neutral: '[--button-color:var(--color-content)]',
    'ut-white': '[--button-color:var(--color-ut-white)]',
    'ut-burnt-orange': '[--button-color:var(--color-ut-burnt-orange)]',
    'ut-charcoal': '[--button-color:var(--color-ut-charcoal)]',
    'ut-orange': '[--button-color:var(--color-ut-orange)]',
    'ut-khaki': '[--button-color:var(--color-ut-khaki)]',
    'ut-steel': '[--button-color:var(--color-ut-steel)]',
    'ut-blue': '[--button-color:var(--color-ut-blue)]',
    'ut-teal': '[--button-color:var(--color-ut-teal)]',
} as const

interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'color'> {
    variant?: 'filled' | 'outline' | 'minimal'
    size?: 'regular' | 'small' | 'mini'
    icon?: React.FC<React.SVGProps<SVGSVGElement>>
    iconProps?: React.SVGProps<SVGSVGElement>
    color: keyof typeof buttonColors
}

/**
 * A reusable button component
 * @returns
 */
export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
    (
        {
            className,
            style,
            variant = 'filled',
            size = 'regular',
            onClick,
            icon,
            iconProps,
            disabled,
            title,
            type = 'button',
            color,
            children,
            ...rest
        },
        ref,
    ) => {
        const Icon = icon
        const isIconOnly = !children && !!icon

        return (
            <button
                type={type}
                ref={ref}
                style={style}
                className={clsx(
                    'flex items-center justify-center rounded-[4px] py-0 text-[1.125rem] enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 active:enabled:scale-[0.96] active:has-enabled:scale-[0.96]',
                    'interaction-transition focusable',
                    buttonColors[color],
                    {
                        'w-auto': !isIconOnly,
                        'bg-(--button-color) text-white!':
                            variant === 'filled' && color !== 'neutral',
                        'bg-surface-hover': variant === 'filled' && color === 'neutral',
                        'text-content': color === 'neutral',
                        'bg-transparent': variant !== 'filled',
                        'text-(--button-color)': variant !== 'filled' && color !== 'neutral',
                        'hover:enabled:bg-(--button-color)/8':
                            variant !== 'filled' && color !== 'neutral',
                        'hover:enabled:bg-surface-hover':
                            variant !== 'filled' && color === 'neutral',
                        'hover:enabled:shadow-md active:enabled:shadow-sm shadow-black/20':
                            variant === 'filled',
                        'border-current border stroke-width-[1px]': variant === 'outline',
                        'border-none': variant === 'minimal',
                        'h-10 gap-spacing-3 px-spacing-5': size === 'regular' && !isIconOnly,
                        'h-10 w-10 p-spacing-2': size === 'regular' && isIconOnly,
                        'h-[35px] gap-spacing-3 px-spacing-3': size === 'small' && !isIconOnly,
                        'h-[35px] w-[35px] p-spacing-2': size === 'small' && isIconOnly,
                        'h-6 p-spacing-2': size === 'mini' && !isIconOnly,
                        'h-6 w-6 p-0': size === 'mini' && isIconOnly,
                    },
                    className,
                )}
                title={title}
                disabled={disabled}
                onClick={disabled ? undefined : onClick}
                {...rest}
            >
                {Icon && <Icon {...iconProps} className={clsx('h-6 w-6', iconProps?.className)} />}
                {!isIconOnly && (
                    <Text
                        variant={size === 'regular' ? 'h4' : 'small'}
                        className="inline-flex translate-y-0.08 items-center gap-2 text-inherit!"
                    >
                        {children}
                    </Text>
                )}
            </button>
        )
    },
)

Button.displayName = 'Button'
