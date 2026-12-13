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
type Pending = { sentAt: number; version: string }

/**
 * The service account's Notion session; one per worker, so logins never overlap. Logging in
 * emails NOTION_SERVICE_EMAIL a magic link, which Email Routing hands to handleNotionEmail.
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
            if (Date.now() - stored.loggedInAt > REFRESH_AFTER) this.ctx.waitUntil(this.login())
            return { token: stored.token, version: stored.version }
        }
        const left = Math.max((await this.login()) + WAIT - Date.now(), 0)
        return Promise.race([next.promise, scheduler.wait(left).then(() => null)])
    }

    /** Notion rejected `token`: forget it (unless a newer one replaced it) and get the next one. */
    async rejected(token: string): Promise<Session | null> {
        if ((await this.ctx.storage.get<Stored>('session'))?.token === token)
            await this.ctx.storage.delete('session')
        return this.session()
    }

    /**
     * Signs in with a login email's magic link; only a session for the service account is kept.
     * Late, repeated, forged or expired links are logged and dropped: a throw would have the
     * sender retry the email for days, so only failures that can clear (network, 5xx) throw.
     */
    async finish(state: string, password: string): Promise<void> {
        const pending = await this.ctx.storage.get<Pending>('pending')
        if (!pending) return console.warn('Dropped a Notion login email: no login is waiting')

        let res: Response
        try {
            // Not retried: the link works once, and a 5xx can come after it was used.
            res = await post(
                pending.version,
                'loginWithEmail',
                { state, password, loginRouteOrigin: 'login' },
                {},
                false,
            )
        } catch (e) {
            if (!(e instanceof ServiceError && !e.retryable)) throw e
            return console.error(`Notion login failed: ${e.message}`)
        }
        const cookies = new Map(
            res.headers.getSetCookie().map((cookie) => {
                const [name, ...value] = cookie.split(';')[0].split('=')
                return [name.trim(), value.join('=')]
            }),
        )
        // The account comes back in the body, and in the notion_user_id cookie.
        const body = await res.json<{ userId?: string }>().catch(() => ({ userId: undefined }))
        const userId = body.userId ?? cookies.get('notion_user_id')
        const token = cookies.get('token_v2')
        if (!token || userId !== this.env.NOTION_SERVICE_USER_ID)
            return console.error(
                `Notion login failed: ${token ? 'got a session' : 'no session cookie'} for ${userId ?? 'no user'}, not NOTION_SERVICE_USER_ID (cookies: ${[...cookies.keys()].join(', ') || 'none'})`,
            )
        await this.ctx.storage.put<Stored>('session', {
            token,
            version: pending.version,
            loggedInAt: Date.now(),
        })
        await this.ctx.storage.delete('pending')
        this.next?.resolve({ token, version: pending.version })
        this.next = undefined
    }

    /**
     * Emails the service account a login link, unless one was sent in the last 15 minutes, and
     * returns when it was sent. The web client version comes from Notion's login page, so it's
     * never older than the session.
     */
    private login(): Promise<number> {
        return (this.sending ??= (async () => {
            const pending = await this.ctx.storage.get<Pending>('pending')
            if (pending && Date.now() - pending.sentAt < RESEND_AFTER) return pending.sentAt

            const page = await fetch('https://app.notion.com/login').catch((e: unknown) => {
                throw new ServiceError(SERVICE, 'NOTION_UNAVAILABLE', true, String(e))
            })
            const version = /data-notion-version="([^"]+)"/.exec(await page.text())?.[1]
            if (!version)
                throw new ServiceError(
                    SERVICE,
                    'NOTION_LOGIN_FAILED',
                    false,
                    `Notion's login page (${page.status}) didn't give its client version`,
                )
            const email = this.env.NOTION_SERVICE_EMAIL
            const options = await post(
                version,
                'getLoginOptions',
                { email, requireWorkTypeEmail: false },
                {},
            )
            const { loginOptionsToken } = await options.json<{ loginOptionsToken?: string }>()
            await post(
                version,
                'sendTemporaryPassword',
                {
                    email,
                    disableLoginLink: false,
                    native: false,
                    isSignup: false,
                    shouldHidePasscode: false,
                    loginOptionsToken,
                    deviceId: crypto.randomUUID(),
                    loginRouteOrigin: 'login',
                },
                {},
            )
            const sentAt = Date.now()
            await this.ctx.storage.put<Pending>('pending', { sentAt, version })
            return sentAt
        })().finally(() => (this.sending = undefined)))
    }
}
