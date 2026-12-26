import clsx from 'clsx'
import React from 'react'

const buttonColors = {
    neutral: {
        filled: 'lhd:bg-surface-hover lhd:text-content',
        unfilled: 'lhd:text-content lhd:hover:enabled:bg-surface-hover',
    },
    'ut-white': {
        filled: 'lhd:bg-ut-white lhd:text-ut-charcoal-900',
        unfilled: 'lhd:text-ut-white lhd:hover:enabled:bg-ut-white/8',
    },
    'ut-burnt-orange': {
        filled: 'lhd:bg-ut-burnt-orange lhd:text-ut-white',
        unfilled: 'lhd:text-ut-burnt-orange lhd:hover:enabled:bg-ut-burnt-orange/8',
    },
    'ut-charcoal': {
        filled: 'lhd:bg-ut-charcoal lhd:text-ut-white',
        unfilled: 'lhd:text-ut-charcoal lhd:hover:enabled:bg-ut-charcoal/8',
    },
    'ut-orange': {
        filled: 'lhd:bg-ut-orange lhd:text-ut-charcoal-900',
        unfilled: 'lhd:text-ut-orange lhd:hover:enabled:bg-ut-orange/8',
    },
    'ut-khaki': {
        filled: 'lhd:bg-ut-khaki lhd:text-ut-charcoal-900',
        unfilled: 'lhd:text-ut-khaki lhd:hover:enabled:bg-ut-khaki/8',
    },
    'ut-steel': {
        filled: 'lhd:bg-ut-steel lhd:text-ut-charcoal-900',
        unfilled: 'lhd:text-ut-steel lhd:hover:enabled:bg-ut-steel/8',
    },
    'ut-blue': {
        filled: 'lhd:bg-ut-blue lhd:text-ut-white',
        unfilled: 'lhd:text-ut-blue lhd:hover:enabled:bg-ut-blue/8',
    },
    'ut-teal': {
        filled: 'lhd:bg-ut-teal lhd:text-ut-charcoal-900',
        unfilled: 'lhd:text-ut-teal lhd:hover:enabled:bg-ut-teal/8',
    },
} as const

export interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'color'> {
    variant?: 'filled' | 'outline' | 'minimal'
    size?: 'regular' | 'small' | 'mini'
    icon?: React.ComponentType<React.SVGProps<SVGSVGElement>>
    iconProps?: React.SVGProps<SVGSVGElement>
    color?: keyof typeof buttonColors
}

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
            color = 'neutral',
            children,
            ...rest
        },
        ref,
    ) => {
        const Icon = icon
        const isIconOnly = !!icon && (children == null || children === false)

        return (
            <button
                type={type}
                ref={ref}
                style={style}
                className={clsx(
                    'lhdui',
                    'lhd:font-sans lhd:inline-flex lhd:items-center lhd:justify-center lhd:rounded-sm lhd:py-0 lhd:enabled:cursor-pointer lhd:disabled:cursor-not-allowed lhd:disabled:opacity-50 lhd:active:enabled:scale-[0.96]',
                    'lhd:interaction-transition lhd:focusable',
                    buttonColors[color][variant === 'filled' ? 'filled' : 'unfilled'],
                    {
                        'lhd:w-auto': !isIconOnly,
                        'lhd:bg-transparent': variant !== 'filled',
                        'lhd:hover:enabled:shadow-md lhd:active:enabled:shadow-sm lhd:shadow-black/20':
                            variant === 'filled',
                        'lhd:border lhd:border-current': variant === 'outline',
                        'lhd:border-none': variant === 'minimal',
                        'lhd:h-10 lhd:gap-spacing-3 lhd:px-spacing-5':
                            size === 'regular' && !isIconOnly,
                        'lhd:h-10 lhd:w-10 lhd:p-spacing-2': size === 'regular' && isIconOnly,
                        'lhd:h-[35px] lhd:gap-spacing-3 lhd:px-spacing-3':
                            size === 'small' && !isIconOnly,
                        'lhd:h-[35px] lhd:w-[35px] lhd:p-spacing-2': size === 'small' && isIconOnly,
                        'lhd:h-6 lhd:p-spacing-2': size === 'mini' && !isIconOnly,
                        'lhd:h-6 lhd:w-6 lhd:p-0': size === 'mini' && isIconOnly,
                    },
                    className,
                )}
                title={title}
                disabled={disabled}
                onClick={disabled ? undefined : onClick}
                {...rest}
            >
                {Icon && (
                    <Icon
                        aria-hidden="true"
                        focusable="false"
                        {...iconProps}
                        className={clsx('lhd:h-6 lhd:w-6', iconProps?.className)}
                    />
                )}
                {!isIconOnly && (
                    <span
                        className={clsx(
                            'lhd:inline-flex lhd:items-center lhd:gap-spacing-3',
                            size === 'regular' ? 'lhd:text-h4' : 'lhd:text-small',
                        )}
                    >
                        {children}
                    </span>
                )}
            </button>
        )
    },
)

Button.displayName = 'Button'
