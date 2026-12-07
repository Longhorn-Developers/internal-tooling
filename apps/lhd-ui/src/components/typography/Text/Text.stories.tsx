import type { Meta, StoryObj } from '@storybook/react-vite'
import Text from './Text'
import { useRef } from 'react'
import { Button } from '../../input/Button/Button'

const meta = {
    title: 'Components/Typography/Text',
    component: Text,
    parameters: {
        layout: 'centered',
    },
    tags: ['autodocs'],
    args: {
        children: 'The quick brown fox jumps over the lazy dog.',
    },
    argTypes: {
        children: { control: 'text' },
    },
} satisfies Meta<typeof Text>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
    args: {},
}

export const AllVariants: Story = {
    args: {
        children: 'The quick brown fox jumps over the lazy dog.',
    },
    render: (props) => (
        <div className="flex flex-col gap-spacing-5">
            <Text {...props} variant="mini" />
            <Text {...props} variant="small" />
            <Text {...props} variant="p" />
            <Text {...props} variant="h4" />
            <Text {...props} variant="h3-sub" />
            <Text {...props} variant="h3" />
            <Text {...props} variant="h2-sub" />
            <Text {...props} variant="h2" />
            <Text {...props} variant="h1-sub" />
            <Text {...props} variant="h1" />
        </div>
    ),
    parameters: {
        design: {
            type: 'figma',
            url: 'https://www.figma.com/file/8tsCay2FRqctrdcZ3r9Ahw/UTRP?type=design&node-id=324-389&mode=design&t=BoS5xBrpSsjgQXqv-4',
        },
    },
}

export const HeadingWithRef: Story = {
    render: function HeadingWithRef() {
        const ref = useRef<HTMLHeadingElement>(null)
        return (
            <div className="flex flex-col gap-spacing-5">
                <Text as="h2" variant="h2" ref={ref} tabIndex={-1}>
                    Notifications
                </Text>
                <Button onClick={() => ref.current?.focus()}>Focus heading</Button>
            </div>
        )
    },
}

export const LinkWithRef: Story = {
    render: function LinkWithRef() {
        const ref = useRef<HTMLAnchorElement>(null)
        return (
            <div className="flex flex-col gap-spacing-5">
                <Text as="a" href="#notifications" ref={ref}>
                    Notification settings
                </Text>
                <Button onClick={() => ref.current?.focus()}>Focus link</Button>
            </div>
        )
    },
}

export const NestedThemes: Story = {
    render: () => (
        <div data-theme="light" className="flex flex-col gap-spacing-5 bg-ut-white p-spacing-5">
            <Text>Light text</Text>
            <div data-theme="dark" className="bg-ut-charcoal-950 p-spacing-5">
                <Text>Dark text</Text>
                <div data-theme="light" className="bg-ut-white p-spacing-5">
                    <Text>Nested light text</Text>
                </div>
            </div>
        </div>
    ),
}
