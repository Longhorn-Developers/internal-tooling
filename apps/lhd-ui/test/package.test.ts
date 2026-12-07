import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vite-plus/test'
import * as ui from '../dist/index.js'

describe('published package', () => {
    it('exports every component in ESM and CommonJS', () => {
        const names = ['Button', 'SwitchButton', 'Text']
        expect(Object.keys(ui).sort()).toEqual(names)
        const require = createRequire(import.meta.url)
        expect(Object.keys(require('../dist/index.cjs')).sort()).toEqual(names)
    })

    it('ships typography and component styles in the exported stylesheet', () => {
        const css = readFileSync(new URL('../dist/styles.css', import.meta.url), 'utf8')
        for (const name of [
            'text-mini',
            'text-small',
            'text-p',
            'text-h4',
            'text-h3-sub',
            'text-h3',
            'text-h2-sub',
            'text-h2',
            'text-h1-sub',
            'text-h1',
            'bg-switch',
            'bg-ut-burnt-orange',
        ]) {
            expect(css, name).toContain(`.${name}{`)
        }
        expect(css).not.toContain('--button-color')
        expect(css).toContain('color:var(--lhdui-color-content)')
    })
})
