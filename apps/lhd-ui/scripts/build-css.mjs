import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, watchFile, unwatchFile } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const output = join(tmpdir(), `lhdui-${process.pid}.css`)
const watch = process.argv.includes('--watch')
const build = spawn(
    'tailwindcss',
    ['-i', 'src/styles.css', '-o', output, '--minify', ...(watch ? ['--watch'] : [])],
    { stdio: 'inherit', shell: process.platform === 'win32' },
)
const write = () => {
    try {
        const css = readFileSync(output, 'utf8')
            .replaceAll('--tw-', '--lhdui-tw-')
            .replace(
                '*,:before,:after,::backdrop{--lhdui-tw-',
                ':where(.lhdui,.lhdui *,.lhdui::before,.lhdui::after,.lhdui *::before,.lhdui *::after){--lhdui-tw-',
            )
        if (css.includes('*,:before,:after,::backdrop{--lhdui-tw-'))
            throw new Error('Unscoped Tailwind properties')
        mkdirSync('dist', { recursive: true })
        writeFileSync('dist/styles.css', css)
    } catch (error) {
        if (error.code !== 'ENOENT') throw error
    }
}
if (watch) watchFile(output, { interval: 200 }, write)
build.on('exit', (code) => {
    if (watch) unwatchFile(output)
    if (code === 0) write()
    process.exitCode = code ?? 1
})
