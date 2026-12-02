import styles from './Text.module.css';
import clsx from 'clsx';
import type React from 'react';
import type { ElementType, ReactNode, Ref } from 'react';

// biome-ignore lint/suspicious/noExplicitAny: TODO:
type ReactTag = keyof React.JSX.IntrinsicElements | React.JSXElementConstructor<any>;
type PropsOf<TTag extends ReactTag> = TTag extends React.ElementType ? Omit<React.ComponentProps<TTag>, 'ref'> : never;

type PropsWeControl = 'as' | 'children';
type CleanProps<TTag extends ReactTag, TOmitableProps extends PropertyKey = never> = Omit<
    PropsOf<TTag>,
    TOmitableProps | PropsWeControl
>;
type OurProps<TTag extends ReactTag> = {
    as?: TTag;
    children?: ReactNode;
    ref?: Ref<HTMLElement>;
};

type AsProps<TTag extends ReactTag, TOverrides = object> = CleanProps<TTag, keyof TOverrides> &
    OurProps<TTag> &
    TOverrides;

const variants = ['mini', 'small', 'p', 'h4', 'h3-sub', 'h3', 'h2-sub', 'h2', 'h1-sub', 'h1'] as const;

type Variant = (typeof variants)[number];

/**
 * Props for the Text component.
 */
export type TextProps<TTag extends ElementType = 'span'> =
    NonNullable<PropsOf<TTag>['className']> extends string
        ? AsProps<
              TTag,
              {
                  variant?: Variant;
              }
          >
        : never;

/**
 * A reusable Text component with props that build on top of the design system for the extension
 */
function Text<TTag extends ElementType = 'span'>({
    as,
    className,
    variant,
    ref,
    ...rest
}: TextProps<TTag>): React.JSX.Element {
    const Comp = as || 'span';
    const mergedClassName = clsx(styles.text, styles[variant || 'p'], 'text-content', className);

    return <Comp className={mergedClassName} {...rest} ref={ref} />;
}

export default Text as <TTag extends ElementType = 'span'>(props: TextProps<TTag>) => React.JSX.Element;

