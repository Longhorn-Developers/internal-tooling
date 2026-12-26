import type { Meta, StoryObj } from '@storybook/react-vite'
import type { SVGProps } from 'react'
import { Button } from './Button'

const PlusIcon = (props: SVGProps<SVGSVGElement>) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" {...props}>
        <path d="M12 5v14M5 12h14" strokeWidth="2" />
    </svg>
)

const colors = [
    'neutral',
    'ut-white',
    'ut-burnt-orange',
    'ut-charcoal',
    'ut-orange',
    'ut-khaki',
    'ut-steel',
    'ut-blue',
    'ut-teal',
] as const
const variants = ['filled', 'outline', 'minimal'] as const

const meta = {
    title: 'Components/Input/Button',
    component: Button,
    parameters: { layout: 'centered' },
    tags: ['autodocs'],
    args: {
        children: 'Button',
        color: 'ut-charcoal',
    },
    argTypes: {
        children: { control: 'text' },
        variant: { control: 'select', options: variants },
        size: { control: 'select', options: ['regular', 'small', 'mini'] },
        color: { control: 'select', options: colors },
        icon: { control: false },
    },
} satisfies Meta<typeof Button>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const Neutral: Story = { args: { variant: 'minimal', color: 'neutral' } }

export const Small: Story = {
    args: { size: 'small' },
    render: (args) => (
        <div className="lhd:flex lhd:gap-spacing-5">
            {variants.map((variant) => (
                <Button {...args} key={variant} variant={variant} />
            ))}
        </div>
    ),
}

export const Mini: Story = { ...Small, args: { size: 'mini' } }

export const IconOnly: Story = {
    args: { children: undefined, icon: PlusIcon, 'aria-label': 'Add item' },
}

export const Disabled: Story = {
    args: { disabled: true },
}

export const Grid: Story = {
    render: (args) => (
        <div className="lhd:flex lhd:flex-col lhd:gap-spacing-5">
            <div className="lhd:flex lhd:gap-spacing-5">
                {variants.map((variant) => (
                    <Button {...args} key={variant} variant={variant} />
                ))}
            </div>
            <div className="lhd:flex lhd:gap-spacing-5">
                {variants.map((variant) => (
                    <Button {...args} key={variant} variant={variant} disabled />
                ))}
            </div>
        </div>
    ),
}

export const PrettyColors: Story = {
    render: (args) => (
        <div className="lhd:flex lhd:flex-col lhd:gap-spacing-5">
            {colors.map((color) => (
                <div className="lhd:flex lhd:items-center lhd:gap-spacing-5" key={color}>
                    <Button {...args} color={color} />
                    <Button {...args} variant="outline" color={color} />
                    <Button {...args} variant="minimal" color={color} />
                    <Button
                        {...args}
                        color={color}
                        icon={PlusIcon}
                        aria-label={`Add item (${color})`}
                    >
                        {null}
                    </Button>
                </div>
            ))}
        </div>
    ),
}
