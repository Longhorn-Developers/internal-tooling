# LHD UI

React components shared by Longhorn Developers projects. Supports React 18 and 19.

## Development

Run `pnpm install` from the repository root. Then use these commands from
`apps/lhd-ui`.

```sh
pnpm storybook
pnpm build
pnpm build-storybook
pnpm exec playwright install chromium
pnpm test
```

Storybook runs at http://localhost:6006. Its theme control switches between
light and dark. `pnpm test` builds the package, checks its exports and CSS,
and runs stories in Chromium. `pnpm test:storybook` runs just the stories.
Install Chromium once before running browser tests.

From the root, run `pnpm lint` and `pnpm exec vp fmt --check` before opening a PR.
Target the `lhd-ui` branch.

## Use in an app

Install `@longhorn-developers/ui` and its React peers. Import the stylesheet once
at your app entry point. Consumers do not need Tailwind.

```tsx
import { Button, SwitchButton, Text } from '@longhorn-developers/ui'
import '@longhorn-developers/ui/styles.css'

function Example() {
    return (
        <>
            <Text as="h2" variant="h2">Notifications</Text>
            <SwitchButton aria-label="Email notifications" defaultChecked={false} />
            <Button color="ut-burnt-orange">Save</Button>
        </>
    )
}
```

`Button` defaults to a neutral fill and accepts `filled`, `outline`, and
`minimal` variants. Use `size` for `regular`, `small`, or `mini`. The `icon`
prop accepts an SVG component. Give icon-only buttons an `aria-label`.
Filled buttons choose a contrasting foreground. Choose outline and minimal
colors that remain readable on your app's background.

`SwitchButton` uses `defaultChecked` when uncontrolled and starts on by default.
Pass `isChecked` and update it in `onChange` to control the value from a parent.
It forwards button attributes and a button ref. Label it with `aria-label`,
`aria-labelledby`, or Headless UI's `Field` and `Label`.

`Text` defaults to a span. `variant` sets its appearance and `as` sets its HTML
element. Its ref follows the chosen element.

## Styles and contributions

Set `data-theme="dark"` on the document or a container to use dark mode.
Semantic colors live in `src/styles.css`. Brand colors, spacing, and typography
live in `src/theme.css`. Use static Tailwind classes so the build can find them.
All component styles ship in the single exported stylesheet.

Keep stories beside their components and export components and prop types from
`src/index.ts`. Add interaction checks to stories when behavior changes.
