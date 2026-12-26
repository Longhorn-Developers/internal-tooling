import type { Meta, StoryObj } from '@storybook/react-vite'
import { Field, Label } from '@headlessui/react'
import { useRef, useState } from 'react'
import { Button } from '../Button/Button'
import { SwitchButton } from './SwitchButton'

const meta = {
    title: 'Components/Input/SwitchButton',
    component: SwitchButton,
    tags: ['autodocs'],
    parameters: { layout: 'centered' },
    args: { 'aria-label': 'Email notifications' },
} satisfies Meta<typeof SwitchButton>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const InitiallyOff: Story = {
    args: { defaultChecked: false },
}

export const Controlled: Story = {
    args: { isChecked: false },
    render: function Controlled(args) {
        const [isChecked, setIsChecked] = useState(args.isChecked)
        return (
            <div className="lhd:flex lhd:items-center lhd:gap-spacing-5">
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
}

export const ParentKeepsValue: Story = {
    args: { isChecked: false },
}

export const Disabled: Story = {
    args: { disabled: true, defaultChecked: false },
}

export const LabelledById: Story = {
    args: { 'aria-label': undefined, 'aria-labelledby': 'email-label' },
    render: (args) => (
        <div className="lhd:flex lhd:items-center lhd:gap-spacing-5">
            <span id="email-label">Email notifications</span>
            <SwitchButton {...args} />
        </div>
    ),
}

export const HeadlessLabel: Story = {
    args: { 'aria-label': undefined },
    render: (args) => (
        <Field className="lhd:flex lhd:items-center lhd:gap-spacing-5">
            <Label>Email notifications</Label>
            <SwitchButton {...args} />
        </Field>
    ),
}

export const ForwardedRef: Story = {
    render: function ForwardedRef(args) {
        const ref = useRef<HTMLButtonElement>(null)
        return (
            <div className="lhd:flex lhd:items-center lhd:gap-spacing-5">
                <SwitchButton {...args} ref={ref} />
                <Button onClick={() => ref.current?.focus()}>Focus switch</Button>
            </div>
        )
    },
}
