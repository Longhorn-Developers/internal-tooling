import PostalMime from 'postal-mime'
import Env = Cloudflare.Env

/**
 * Mail Email Routing delivers to NOTION_SERVICE_EMAIL. A login email's magic link carries
 * everything the login needs; anything else is dropped. A forged link can't plant someone else's
 * session: NotionSession only keeps one for the service account.
 */
export async function handleNotionEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
    if (message.to.toLowerCase() !== env.NOTION_SERVICE_EMAIL.toLowerCase())
        return message.setReject('Unknown address')

    const { html = '', text = '' } = await PostalMime.parse(message.raw)
    // Plain text has the link as-is; HTML encodes entities in it.
    const found =
        /https:\/\/[\w.-]*notion\.(?:com|so)\/loginwithemail\?[^\s"'<>]+/.exec(
            `${text}\n${html}`,
        )?.[0] ?? ''
    const query = new URLSearchParams(
        found
            .split('?')[1]
            ?.replaceAll('&amp;', '&')
            .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code))),
    )
    const [state, password] = [query.get('state'), query.get('password')]
    if (!state || !password)
        return console.error(`Dropped an email from ${message.from}: no Notion login link in it`)
    await env.NOTION_SESSION!.getByName('session').finish(state, password)
}
