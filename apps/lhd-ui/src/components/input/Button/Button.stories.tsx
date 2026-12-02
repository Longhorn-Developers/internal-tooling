import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from './Button';

// More on how to set up stories at: https://storybook.js.org/docs/writing-stories#default-export
const meta = {
    title: 'Components/Input/Button',
    component: Button,
    parameters: {
        // Optional parameter to center the component in the Canvas. More info: https://storybook.js.org/docs/configure/story-layout
        layout: 'centered',
    },
    // This component will have an automatically generated Autodocs entry: https://storybook.js.org/docs/writing-docs/autodocs
    tags: ['autodocs'],
    // More on argTypes: https://storybook.js.org/docs/api/argtypes
    args: {
        children: 'Button',
        color: 'ut-charcoal',
    },
    argTypes: {
        children: { control: 'text' },
        variant: {
            control: 'select',
            options: ['filled', 'outline', 'minimal'],
        },
    },
} satisfies Meta<typeof Button>;

export default meta;
type Story = StoryObj<typeof meta>;

// More on writing stories with args: https://storybook.js.org/docs/writing-stories/args
export const Default: Story = {
    args: {
        variant: 'filled',
        color: 'ut-charcoal',
    },
};

export const Neutral: Story = {
    args: {
        variant: 'minimal',
        color: 'neutral',
    },
};

export const Small: Story = {
    args: {
        children: 'Button',
    },
    render: props => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
            <div style={{ display: 'flex', gap: '15px' }}>
                <Button {...props} variant='filled' color='ut-charcoal' size='small'>
                    Button
                </Button>
                <Button {...props} variant='outline' color='ut-charcoal' size='small'>
                    Button
                </Button>
                <Button {...props} variant='minimal' color='ut-charcoal' size='small'>
                    Button
                </Button>
            </div>
            <hr />
            <div style={{ display: 'flex', gap: '15px' }}>
                <Button {...props} variant='filled' color='ut-charcoal' size='small' />
                <Button {...props} variant='outline' color='ut-charcoal' size='small' />
                <Button {...props} variant='minimal' color='ut-charcoal' size='small' />
            </div>
        </div>
    ),
};

export const Mini: Story = {
    args: {
        children: 'Button',
    },
    render: props => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
            <div style={{ display: 'flex', gap: '15px' }}>
                <Button {...props} variant='filled' color='ut-charcoal' size='mini'>
                    Button
                </Button>
                <Button {...props} variant='outline' color='ut-charcoal' size='mini'>
                    Button
                </Button>
                <Button {...props} variant='minimal' color='ut-charcoal' size='mini'>
                    Button
                </Button>
            </div>
            <hr />
            <div style={{ display: 'flex', gap: '15px' }}>
                <Button {...props} variant='filled' color='ut-charcoal' size='mini' />
                <Button {...props} variant='outline' color='ut-charcoal' size='mini' />
                <Button {...props} variant='minimal' color='ut-charcoal' size='mini' />
            </div>
        </div>
    ),
};

export const Disabled: Story = {
    args: {
        variant: 'filled',
        color: 'ut-charcoal',
        disabled: true,
    },
};

export const Grid: Story = {
    render: props => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
            <div style={{ display: 'flex', gap: '15px' }}>
                <Button {...props} variant='filled' color='ut-charcoal' />
                <Button {...props} variant='outline' color='ut-charcoal' />
                <Button {...props} variant='minimal' color='ut-charcoal' />
            </div>

            <hr />

            <div style={{ display: 'flex', gap: '15px' }}>
                <Button {...props} variant='filled' color='ut-charcoal' disabled />
                <Button {...props} variant='outline' color='ut-charcoal' disabled />
                <Button {...props} variant='minimal' color='ut-charcoal' disabled />
            </div>
        </div>
    ),
};

export const PrettyColors: Story = {
    args: {
        children: 'Button',
    },
    render: props => {
        const colorsNames = [
            'neutral',
            'ut-white',
            'ut-burnt-orange',
            'ut-charcoal',
            'ut-orange',
            'ut-khaki',
            'ut-steel',
            'ut-blue',
            'ut-teal',
        ] as const;

        return (
            <div
                style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '15px',
                }}
            >
                {colorsNames.map(color => (
                    <div style={{ display: 'flex', gap: '15px' }} key={color}>
                        <Button {...props} variant='filled' color={color}>
                            Button
                        </Button>
                        <Button {...props} variant='outline' color={color}>
                            Button
                        </Button>
                        <Button {...props} variant='minimal' color={color}>
                            Button
                        </Button>
                        <Button {...props} variant='filled' color={color} />
                        <Button {...props} variant='outline' color={color} />
                        <Button {...props} variant='minimal' color={color} />
                    </div>
                ))}
            </div>
        );
    },
};
