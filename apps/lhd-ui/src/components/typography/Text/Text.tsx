import clsx from 'clsx'
import { forwardRef, type ComponentPropsWithRef, type ElementType, type ReactNode } from 'react'

const variants = {
    mini: 'lhd:text-mini',
    small: 'lhd:text-small',
    p: 'lhd:text-p',
    h4: 'lhd:text-h4',
    'h3-sub': 'lhd:text-h3-sub',
    h3: 'lhd:text-h3',
    'h2-sub': 'lhd:text-h2-sub',
    h2: 'lhd:text-h2',
    'h1-sub': 'lhd:text-h1-sub',
    h1: 'lhd:text-h1',
} as const

export type TextVariant = keyof typeof variants

type OwnProps<TTag extends ElementType> = {
    as?: TTag
    variant?: TextVariant
    className?: string
    children?: ReactNode
}

export type TextProps<TTag extends ElementType = 'span'> = OwnProps<TTag> &
    Omit<ComponentPropsWithRef<TTag>, keyof OwnProps<TTag>>

type TextComponent = {
    <TTag extends ElementType = 'span'>(props: TextProps<TTag>): ReactNode
    displayName?: string
}

/** `variant` sets typography. Use `as` to choose the HTML element. */
export const Text: TextComponent = forwardRef<HTMLElement, OwnProps<ElementType>>(
    ({ as: Comp = 'span', variant = 'p', className, ...props }, ref) => (
        <Comp
            {...props}
            ref={ref}
            className={clsx(
                'lhdui',
                'lhd:font-sans lhd:not-italic lhd:text-content',
                variants[variant],
                className,
            )}
        />
    ),
)

Text.displayName = 'Text'

export default Text
