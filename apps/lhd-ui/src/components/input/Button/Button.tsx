import clsx from 'clsx'
import React from 'react'

const buttonColors = {
    neutral: {
        filled: 'bg-surface-hover text-content',
        unfilled: 'text-content hover:enabled:bg-surface-hover',
    },
    'ut-white': {
        filled: 'bg-ut-white text-ut-charcoal-900',
        unfilled: 'text-ut-white hover:enabled:bg-ut-white/8',
    },
    'ut-burnt-orange': {
        filled: 'bg-ut-burnt-orange text-ut-white',
        unfilled: 'text-ut-burnt-orange hover:enabled:bg-ut-burnt-orange/8',
    },
    'ut-charcoal': {
        filled: 'bg-ut-charcoal text-ut-white',
        unfilled: 'text-ut-charcoal hover:enabled:bg-ut-charcoal/8',
    },
    'ut-orange': {
        filled: 'bg-ut-orange text-ut-charcoal-900',
        unfilled: 'text-ut-orange hover:enabled:bg-ut-orange/8',
    },
    'ut-khaki': {
        filled: 'bg-ut-khaki text-ut-charcoal-900',
        unfilled: 'text-ut-khaki hover:enabled:bg-ut-khaki/8',
    },
    'ut-steel': {
        filled: 'bg-ut-steel text-ut-charcoal-900',
        unfilled: 'text-ut-steel hover:enabled:bg-ut-steel/8',
    },
    'ut-blue': {
        filled: 'bg-ut-blue text-ut-white',
        unfilled: 'text-ut-blue hover:enabled:bg-ut-blue/8',
    },
    'ut-teal': {
        filled: 'bg-ut-teal text-ut-charcoal-900',
        unfilled: 'text-ut-teal hover:enabled:bg-ut-teal/8',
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
                    'inline-flex items-center justify-center rounded-sm py-0 enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 active:enabled:scale-[0.96]',
                    'interaction-transition focusable',
                    buttonColors[color][variant === 'filled' ? 'filled' : 'unfilled'],
                    {
                        'w-auto': !isIconOnly,
                        'bg-transparent': variant !== 'filled',
                        'hover:enabled:shadow-md active:enabled:shadow-sm shadow-black/20':
                            variant === 'filled',
                        'border border-current': variant === 'outline',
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
                {Icon && (
                    <Icon
                        aria-hidden="true"
                        focusable="false"
                        {...iconProps}
                        className={clsx('h-6 w-6', iconProps?.className)}
                    />
                )}
                {!isIconOnly && (
                    <span
                        className={clsx(
                            'inline-flex items-center gap-spacing-3',
                            size === 'regular' ? 'text-h4' : 'text-small',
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
