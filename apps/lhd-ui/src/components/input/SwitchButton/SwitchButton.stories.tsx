import type { Meta, StoryObj } from '@storybook/react-vite'
import { Field, Label } from '@headlessui/react'
import { expect, fn } from 'storybook/test'
import { useRef, useState } from 'react'
import { Button } from '../Button/Button'
import { SwitchButton } from './SwitchButton'

const meta = {
    title: 'Components/Input/SwitchButton',
    component: SwitchButton,
    tags: ['autodocs'],
    parameters: { layout: 'centered' },
    args: { 'aria-label': 'Email notifications', onChange: fn() },
} satisfies Meta<typeof SwitchButton>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
    play: async ({ canvas, userEvent, args }) => {
        const toggle = canvas.getByRole('switch', { name: 'Email notifications' })
        await expect(toggle).toBeChecked()
        await userEvent.click(toggle)
        await expect(toggle).not.toBeChecked()
        await expect(args.onChange).toHaveBeenLastCalledWith(false)
        await userEvent.keyboard(' ')
        await expect(toggle).toBeChecked()
        await expect(args.onChange).toHaveBeenLastCalledWith(true)
    },
}

export const InitiallyOff: Story = {
    args: { defaultChecked: false },
    play: async ({ canvas, userEvent }) => {
        const toggle = canvas.getByRole('switch', { name: 'Email notifications' })
        await expect(toggle).not.toBeChecked()
        await userEvent.click(toggle)
        await expect(toggle).toBeChecked()
    },
}

export const Controlled: Story = {
    args: { isChecked: false },
    render: function Controlled(args) {
        const [isChecked, setIsChecked] = useState(args.isChecked)
        return (
            <div className="flex items-center gap-spacing-5">
                <SwitchButton
                    {...args}
                    isChecked={isChecked}
                    onChange={(checked) => {
                        args.onChange?.(checked)
                        setIsChecked(checked)
                    }}
                />
                <Button onClick={() => setIsChecked(false)}>Reset</Button>
            </div>
        )
    },
    play: async ({ canvas, userEvent, args }) => {
        const toggle = canvas.getByRole('switch', { name: 'Email notifications' })
        await expect(toggle).not.toBeChecked()
        await userEvent.click(toggle)
        await expect(toggle).toBeChecked()
        await expect(args.onChange).toHaveBeenLastCalledWith(true)
        await userEvent.click(canvas.getByRole('button', { name: 'Reset' }))
        await expect(toggle).not.toBeChecked()
    },
}

export const ParentKeepsValue: Story = {
    args: { isChecked: false },
    play: async ({ canvas, userEvent, args }) => {
        const toggle = canvas.getByRole('switch', { name: 'Email notifications' })
        await userEvent.click(toggle)
        await expect(args.onChange).toHaveBeenLastCalledWith(true)
        await expect(toggle).not.toBeChecked()
    },
}

export const Disabled: Story = {
    args: { disabled: true, defaultChecked: false },
    play: async ({ canvas, userEvent, args }) => {
        const toggle = canvas.getByRole('switch', { name: 'Email notifications' })
        await expect(toggle).toBeDisabled()
        await userEvent.click(toggle)
        await expect(toggle).not.toBeChecked()
        await expect(args.onChange).not.toHaveBeenCalled()
    },
}

export const LabelledById: Story = {
    args: { 'aria-label': undefined, 'aria-labelledby': 'email-label' },
    render: (args) => (
        <div className="flex items-center gap-spacing-5">
            <span id="email-label">Email notifications</span>
            <SwitchButton {...args} />
        </div>
    ),
    play: async ({ canvas }) => {
        await expect(canvas.getByRole('switch', { name: 'Email notifications' })).toHaveAttribute(
            'aria-labelledby',
            'email-label',
        )
    },
}

export const HeadlessLabel: Story = {
    args: { 'aria-label': undefined },
    render: (args) => (
        <Field className="flex items-center gap-spacing-5">
            <Label>Email notifications</Label>
            <SwitchButton {...args} />
        </Field>
    ),
    play: async ({ canvas, userEvent }) => {
        const toggle = canvas.getByRole('switch', { name: 'Email notifications' })
        await userEvent.click(canvas.getByText('Email notifications'))
        await expect(toggle).not.toBeChecked()
    },
}

export const ForwardedRef: Story = {
    render: function ForwardedRef(args) {
        const ref = useRef<HTMLButtonElement>(null)
        return (
            <div className="flex items-center gap-spacing-5">
                <SwitchButton {...args} ref={ref} />
                <Button onClick={() => ref.current?.focus()}>Focus switch</Button>
            </div>
        )
    },
    play: async ({ canvas, userEvent }) => {
        await userEvent.click(canvas.getByRole('button', { name: 'Focus switch' }))
        await expect(canvas.getByRole('switch', { name: 'Email notifications' })).toHaveFocus()
    },
}
