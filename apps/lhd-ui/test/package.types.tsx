import { createRef, forwardRef, type ComponentPropsWithoutRef, type SVGProps } from 'react'
import { Button, SwitchButton, Text } from '../dist/index.js'

const anchorRef = createRef<HTMLAnchorElement>()
const buttonRef = createRef<HTMLButtonElement>()
const Icon = (props: SVGProps<SVGSVGElement>) => <svg {...props} />
const Link = forwardRef<HTMLAnchorElement, ComponentPropsWithoutRef<'a'>>((props, ref) => (
    <a {...props} ref={ref} />
))

export const validConsumers = (
    <>
        <Text as="a" href="/settings" ref={anchorRef}>
            Settings
        </Text>
        <Text as={Link} href="/settings" ref={anchorRef}>
            Settings
        </Text>
        <Text as="button" type="button" ref={buttonRef}>
            Save
        </Text>
        <Text>Default span</Text>
        <Button icon={Icon} aria-label="Add" ref={buttonRef} />
        <SwitchButton ref={buttonRef} aria-labelledby="label" disabled defaultChecked={false} />
    </>
)

// @ts-expect-error A button cannot receive an anchor ref.
export const wrongRef = <Text as="button" ref={anchorRef} />
// @ts-expect-error A button does not have an href.
export const wrongElementProp = <Text as="button" href="/settings" />
// @ts-expect-error Text defaults to a span, not an anchor.
export const wrongDefaultProp = <Text href="/settings" />
