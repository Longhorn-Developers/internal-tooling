import clsx from 'clsx';
import React from 'react';
import Text from '../../typography/Text/Text';

const buttonColors = {
    'ut-white': {
        filled: 'bg-ut-white text-white!',
        outline: 'bg-transparent text-ut-white hover:enabled:bg-ut-white/8',
        minimal: 'bg-transparent text-ut-white hover:enabled:bg-ut-white/8',
    },
    'ut-burnt-orange': {
        filled: 'bg-ut-burnt-orange text-white!',
        outline: 'bg-transparent text-ut-burnt-orange hover:enabled:bg-ut-burnt-orange/8',
        minimal: 'bg-transparent text-ut-burnt-orange hover:enabled:bg-ut-burnt-orange/8',
    },
    'ut-charcoal': {
        filled: 'bg-ut-charcoal text-white!',
        outline: 'bg-transparent text-ut-charcoal hover:enabled:bg-ut-charcoal/8',
        minimal: 'bg-transparent text-ut-charcoal hover:enabled:bg-ut-charcoal/8',
    },
    'ut-orange': {
        filled: 'bg-ut-orange text-white!',
        outline: 'bg-transparent text-ut-orange hover:enabled:bg-ut-orange/8',
        minimal: 'bg-transparent text-ut-orange hover:enabled:bg-ut-orange/8',
    },
    'ut-khaki': {
        filled: 'bg-ut-khaki text-white!',
        outline: 'bg-transparent text-ut-khaki hover:enabled:bg-ut-khaki/8',
        minimal: 'bg-transparent text-ut-khaki hover:enabled:bg-ut-khaki/8',
    },
    'ut-steel': {
        filled: 'bg-ut-steel text-white!',
        outline: 'bg-transparent text-ut-steel hover:enabled:bg-ut-steel/8',
        minimal: 'bg-transparent text-ut-steel hover:enabled:bg-ut-steel/8',
    },
    'ut-blue': {
        filled: 'bg-ut-blue text-white!',
        outline: 'bg-transparent text-ut-blue hover:enabled:bg-ut-blue/8',
        minimal: 'bg-transparent text-ut-blue hover:enabled:bg-ut-blue/8',
    },
    'ut-teal': {
        filled: 'bg-ut-teal text-white!',
        outline: 'bg-transparent text-ut-teal hover:enabled:bg-ut-teal/8',
        minimal: 'bg-transparent text-ut-teal hover:enabled:bg-ut-teal/8',
    },
} as const;

interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'color'> {
    variant?: 'filled' | 'outline' | 'minimal';
    size?: 'regular' | 'small' | 'mini';
    icon?: React.FC<React.SVGProps<SVGSVGElement>>;
    iconProps?: React.SVGProps<SVGSVGElement>;
    color: keyof typeof buttonColors;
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
        ref
    ) => {
        const Icon = icon;
        const isIconOnly = !children && !!icon;

        return (
            <button
                type={type}
                ref={ref}
                style={style}
                className={clsx(
                    'flex items-center justify-center rounded-[4px] py-0 text-[1.125rem] disabled:cursor-not-allowed disabled:opacity-50 active:enabled:scale-[0.96] active:has-[:enabled]:scale-[0.96]',
                    'interaction-transition focusable',
                    buttonColors[color][variant],
                    {
                        'w-auto': !isIconOnly,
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
                    className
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
                        className='inline-flex translate-y-0.08 items-center gap-2'
                    >
                        {children}
                    </Text>
                )}
            </button>
        );
    }
);

Button.displayName = 'Button';
