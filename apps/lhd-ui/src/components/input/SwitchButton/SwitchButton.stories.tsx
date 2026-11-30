import type { Meta, StoryObj } from '@storybook/react-vite';
import SwitchButton from './SwitchButton';

const meta = {
    title: 'Components/Input/SwitchButton',
    component: SwitchButton,
    tags: ['autodocs'],
    parameters: {
        layout: 'centered',
    },
} satisfies Meta<typeof SwitchButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
    args: {
        isChecked: true,
    },
};

