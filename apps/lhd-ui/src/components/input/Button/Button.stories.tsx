import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn } from 'storybook/test'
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
        onClick: fn(),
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

export const Default: Story = {
    play: async ({ canvas, userEvent, args }) => {
        const button = canvas.getByRole('button', { name: 'Button' })
        await userEvent.click(button)
        await expect(args.onClick).toHaveBeenCalledTimes(1)
        await userEvent.keyboard('{Enter}')
        await expect(args.onClick).toHaveBeenCalledTimes(2)
    },
}

export const Neutral: Story = { args: { variant: 'minimal', color: 'neutral' } }

export const Small: Story = {
    args: { size: 'small' },
    render: (args) => (
        <div className="flex gap-spacing-5">
            {variants.map((variant) => (
                <Button {...args} key={variant} variant={variant} />
            ))}
        </div>
    ),
}

export const Mini: Story = { ...Small, args: { size: 'mini' } }

export const IconOnly: Story = {
    args: { children: undefined, icon: PlusIcon, 'aria-label': 'Add item' },
    play: async ({ canvas, userEvent, args }) => {
        await userEvent.click(canvas.getByRole('button', { name: 'Add item' }))
        await expect(args.onClick).toHaveBeenCalledTimes(1)
    },
}

export const Disabled: Story = {
    args: { disabled: true },
    play: async ({ canvas, userEvent, args }) => {
        const button = canvas.getByRole('button', { name: 'Button' })
        await expect(button).toBeDisabled()
        await userEvent.click(button)
        await expect(args.onClick).not.toHaveBeenCalled()
    },
}

export const Grid: Story = {
    render: (args) => (
        <div className="flex flex-col gap-spacing-5">
            <div className="flex gap-spacing-5">
                {variants.map((variant) => (
                    <Button {...args} key={variant} variant={variant} />
                ))}
            </div>
            <div className="flex gap-spacing-5">
                {variants.map((variant) => (
                    <Button {...args} key={variant} variant={variant} disabled />
                ))}
            </div>
        </div>
    ),
}

function luminance(color: string) {
    const values =
        color
            .match(/[\d.]+/g)
            ?.slice(0, 3)
            .map(Number) ?? []
    if (values.length !== 3) throw new Error(`Expected an RGB color, received ${color}`)
    const channels = values.map((value) => {
        const channel = value / 255
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    })
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

export const PrettyColors: Story = {
    render: (args) => (
        <div className="flex flex-col gap-spacing-5">
            {colors.map((color) => (
                <div className="flex items-center gap-spacing-5" key={color}>
                    <Button {...args} color={color} data-filled={color} />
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
    play: async ({ canvasElement }) => {
        const buttons = canvasElement.querySelectorAll('[data-filled]')
        await expect(buttons).toHaveLength(colors.length)
        for (const button of buttons) {
            const styles = getComputedStyle(button)
            const foreground = luminance(styles.color)
            const background = luminance(styles.backgroundColor)
            const contrast =
                (Math.max(foreground, background) + 0.05) /
                (Math.min(foreground, background) + 0.05)
            await expect(contrast, button.getAttribute('data-filled') ?? '').toBeGreaterThanOrEqual(
                4.5,
            )
        }
    },
}
