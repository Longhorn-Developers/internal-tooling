import type { NotionSession } from '../../src/notion/notion-session'
import { authorized } from './sql-api'

/** Body of a POST to the test UI's /api/notion-session: one NotionSession method the portal calls. */
type SessionRequest = { method: 'session' } | { method: 'rejected'; token: string }

/**
 * The deployed worker's Notion session, for local workers: their own would log in, but the login
 * email goes to the deployed worker. Like /api/sql, it needs the NOTION_SESSION binding and
 * STAGING_DB_TOKEN; every other case answers 404.
 */
export async function handleNotionSession(
    request: Request,
    env: { NOTION_SESSION?: DurableObjectNamespace<NotionSession>; STAGING_DB_TOKEN?: string },
): Promise<Response> {
    if (
        !env.NOTION_SESSION ||
        request.method !== 'POST' ||
        !(await authorized(request, env.STAGING_DB_TOKEN))
    )
        return new Response('Not found', { status: 404 })

    const body = await request.json<Partial<SessionRequest>>().catch(() => null)
    const session = env.NOTION_SESSION.getByName('session')
    if (body?.method === 'session') return Response.json(await session.session())
    if (body?.method === 'rejected' && typeof body.token === 'string')
        return Response.json(await session.rejected(body.token))
    return new Response('Expected { method: "session" } or { method: "rejected", token }', {
        status: 400,
    })
}

/**
 * A stand-in for the NOTION_SESSION binding that uses the deployed test UI's session through
 * /api/notion-session. It covers what NotionWorkspace calls (getByName, session and rejected).
 */
export function remoteNotionSession(
    dbUrl?: string,
    token?: string,
): DurableObjectNamespace<NotionSession> {
    if (!dbUrl || !token)
        throw new Error('STAGING_DB_URL and STAGING_DB_TOKEN must be set in test-ui/.dev.vars')
    const send = async (request: SessionRequest) => {
        const response = await fetch(new URL('/api/notion-session', dbUrl), {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(request),
        })
        if (!response.ok)
            throw new Error(
                `Staging Notion session request failed (${response.status}): ${await response.text()}`,
            )
        return response.json()
    }
    const stub = {
        session: () => send({ method: 'session' }),
        rejected: (rejected: string) => send({ method: 'rejected', token: rejected }),
    }
    // Partial on purpose, like remoteD1: the portal only calls getByName(...).session/rejected.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { getByName: () => stub } as unknown as DurableObjectNamespace<NotionSession>
}
