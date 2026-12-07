import { defineConfig } from 'vite-plus'
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin'
import { playwright } from 'vite-plus/test/browser-playwright'

export default defineConfig({
    test: {
        projects: [
            {
                plugins: [storybookTest({ configDir: import.meta.dirname + '/.storybook' })],
                test: {
                    name: 'storybook',
                    browser: {
                        enabled: true,
                        headless: true,
                        provider: playwright(),
                        instances: [{ browser: 'chromium' }],
                    },
                },
            },
            {
                test: {
                    name: 'package',
                    environment: 'node',
                    include: ['test/**/*.test.ts'],
                },
            },
        ],
    },
    pack: {
        entry: ['src/index.ts'],
        format: ['cjs', 'esm'],
        dts: true,
        tsconfig: 'tsconfig.build.json',
        sourcemap: true,
        clean: true,
        // Match previous tsup output names (index.js / index.cjs / index.d.ts)
        // instead of tsdown's node-platform default (.mjs / .d.mts).
        platform: 'neutral',
        fixedExtension: false,
        deps: {
            neverBundle: ['react', 'react-dom'],
        },
    },
})
