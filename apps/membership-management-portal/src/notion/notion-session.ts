import { DurableObject } from 'cloudflare:workers'
import { ServiceError } from '../service'
import { SERVICE, post } from './notion-api'

const DAY = 86_400_000
const REFRESH_AFTER = 30 * DAY // Notion ends a session at most 90 days after its login
const RESEND_AFTER = DAY / 96 // a login email gets 15 minutes to arrive before another is sent
const WAIT = 60_000 // how long a caller waits for a login email to arrive

/** A signed-in session and the web client version it logged in with. */
export type Session = { token: string; version: string }
type Stored = Session & { loggedInAt: number }
/** A sent login email: Notion only takes its code with the state and cookies it was sent with. */
type Pending = { sentAt: number; version: string; csrfState: string; cookies: string }

/** Adds the cookies a response sets to `jar` (name → value). */
const keep = (jar: Map<string, string>, res: Response) => {
    for (const cookie of res.headers.getSetCookie()) {
        const [name, ...value] = cookie.split(';')[0].split('=')
        jar.set(name.trim(), value.join('='))
    }
    return jar
}
const header = (jar: Map<string, string>) =>
    [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
const ago = (time: number) => `${Math.round((Date.now() - time) / 1000)}s ago`
const log = (message: string) => console.log(`Notion login: ${message}`)
const fail = (message: string) => {
    console.error(`Notion login: ${message}`)
    return new ServiceError(SERVICE, 'NOTION_LOGIN_FAILED', false, message)
}

/**
 * The service account's Notion session; one per worker, so logins never overlap. Logging in
 * emails NOTION_SERVICE_EMAIL a login code, which Email Routing hands to handleNotionEmail.
 * Logs never include the session, the code or the login state.
 */
export class NotionSession extends DurableObject {
    private sending?: Promise<number>
    private next?: PromiseWithResolvers<Session>

    /**
     * The session. Without one it logs in and waits until a minute after the email was sent, then
     * gives up with null. A session over a month old is replaced in the background.
     */
    async session(): Promise<Session | null> {
        // Before any await, so a login that finishes from here on is seen.
        const next = (this.next ??= Promise.withResolvers())
        const stored = await this.ctx.storage.get<Stored>('session')
        if (stored) {
            if (Date.now() - stored.loggedInAt > REFRESH_AFTER) {
                log(`the session is from ${ago(stored.loggedInAt)}; replacing it in the background`)
                this.ctx.waitUntil(this.login())
            }
            return { token: stored.token, version: stored.version }
        }
        const sentAt = await this.login()
        const session = await Promise.race([
            next.promise,
            scheduler.wait(Math.max(sentAt + WAIT - Date.now(), 0)).then(() => null),
        ])
        if (!session) log(`no session yet; the login email was sent ${ago(sentAt)}`)
        return session
    }

    /** Notion rejected `token`: forget it (unless a newer one replaced it) and get the next one. */
    async rejected(token: string): Promise<Session | null> {
        if ((await this.ctx.storage.get<Stored>('session'))?.token === token) {
            log('Notion rejected the session; logging in again')
            await this.ctx.storage.delete('session')
        }
        return this.session()
    }

    /**
     * Signs in with a login email's code; only a session for the service account is kept. Late,
     * repeated or wrong codes are logged and dropped: a throw would have the sender retry the email
     * for days, so only failures that can clear (network, 5xx) throw. A refused code ends the
     * login, so the next sync sends a new email right away.
     */
    async finish(code: string): Promise<void> {
        const pending = await this.ctx.storage.get<Pending>('pending')
        if (!pending?.csrfState)
            return console.warn('Notion login: dropped a login email: none was sent')
        log(`got the login email sent ${ago(pending.sentAt)}`)

        let res: Response
        try {
            // Not retried: the code works once, and a 5xx can come after it was used.
            res = await post(
                pending.version,
                'loginWithEmail',
                { state: pending.csrfState, password: code, loginRouteOrigin: 'login' },
                { cookie: pending.cookies },
                false,
            )
        } catch (e) {
            if (!(e instanceof ServiceError && !e.retryable)) throw e
            await this.ctx.storage.delete('pending')
            return void fail(`Notion refused the code (${e.message}); the next sync sends another`)
        }
        const cookies = keep(new Map(), res)
        // The account comes back in the body, and in the notion_user_id cookie.
        const body = await res.json<{ userId?: string }>().catch(() => ({ userId: undefined }))
        const userId = body.userId ?? cookies.get('notion_user_id')
        const token = cookies.get('token_v2')
        if (!token || userId !== this.env.NOTION_SERVICE_USER_ID) {
            await this.ctx.storage.delete('pending')
            return void fail(
                `${token ? 'got a session' : 'no session cookie'} for ${userId ?? 'no user'}, not NOTION_SERVICE_USER_ID (cookies: ${[...cookies.keys()].join(', ') || 'none'})`,
            )
        }
        await this.ctx.storage.put<Stored>('session', {
            token,
            version: pending.version,
            loggedInAt: Date.now(),
        })
        await this.ctx.storage.delete('pending')
        log(`logged in as NOTION_SERVICE_USER_ID with client ${pending.version}`)
        this.next?.resolve({ token, version: pending.version })
        this.next = undefined
    }

    /**
     * Emails the service account a login code, unless one was sent in the last 15 minutes, and
     * returns when it was sent. Like the web app, it keeps the cookies Notion sets along the way
     * and the state it returns, which the code only works with. The web client version comes from
     * Notion's login page, so it's never older than the session.
     */
    private login(): Promise<number> {
        return (this.sending ??= (async () => {
            const pending = await this.ctx.storage.get<Pending>('pending')
            // One without csrfState is from before it was kept, and can't finish.
            if (pending?.csrfState && Date.now() - pending.sentAt < RESEND_AFTER) {
                log(`still waiting for the login email sent ${ago(pending.sentAt)}`)
                return pending.sentAt
            }

            const jar = new Map<string, string>()
            const page = await fetch('https://app.notion.com/login').catch((e: unknown) => {
                throw new ServiceError(SERVICE, 'NOTION_UNAVAILABLE', true, String(e))
            })
            keep(jar, page)
            const version = /data-notion-version="([^"]+)"/.exec(await page.text())?.[1]
            if (!version)
                throw fail(`Notion's login page (${page.status}) didn't give its client version`)
            const send = async <T>(endpoint: string, body: object, retry = true) => {
                const res = await post(
                    version,
                    endpoint,
                    body,
                    { cookie: header(jar) },
                    retry,
                ).catch((e: unknown) => {
                    throw e instanceof ServiceError && !e.retryable
                        ? fail(`${endpoint} failed: ${e.message}`)
                        : e
                })
                keep(jar, res)
                return res.json<T>()
            }

            const email = this.env.NOTION_SERVICE_EMAIL
            const options = await send<{
                loginOptionsToken?: string
                hasAccount?: boolean
                challengeProvider?: string
            }>('getLoginOptions', { email, requireWorkTypeEmail: false })
            // Earlier logins sent their email without answering it, so it may not be enforced.
            if (options.challengeProvider)
                console.warn(
                    `Notion login: Notion asked for a ${options.challengeProvider} CAPTCHA; trying without it`,
                )
            if (options.hasAccount === false)
                throw fail('NOTION_SERVICE_EMAIL has no Notion account')
            if (!options.loginOptionsToken) throw fail('getLoginOptions gave no loginOptionsToken')

            const deviceId =
                jar.get('notion_browser_id') ?? jar.get('device_id') ?? crypto.randomUUID()
            // Not retried: a 5xx can come after the email was sent.
            const { csrfState } = await send<{ csrfState?: string }>(
                'sendTemporaryPassword',
                {
                    email,
                    disableLoginLink: false,
                    native: false,
                    isSignup: false,
                    shouldHidePasscode: false,
                    loginOptionsToken: options.loginOptionsToken,
                    deviceId,
                    loginRouteOrigin: 'login',
                },
                false,
            )
            if (!csrfState) throw fail('sendTemporaryPassword gave no csrfState')

            const sentAt = Date.now()
            await this.ctx.storage.put<Pending>('pending', {
                sentAt,
                version,
                csrfState,
                cookies: header(jar),
            })
            log(
                `emailed a login code to NOTION_SERVICE_EMAIL (client ${version}, cookies: ${[...jar.keys()].join(', ') || 'none'})`,
            )
            return sentAt
        })().finally(() => (this.sending = undefined)))
    }
}
