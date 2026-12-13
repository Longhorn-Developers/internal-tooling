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

    const { html = '' } = await PostalMime.parse(message.raw)
    const href = /href="(https:\/\/app\.notion\.com\/loginwithemail\?[^"]+)"/.exec(html)?.[1]
    if (!href) return
    const link = new URL(href.replaceAll('&amp;', '&').replaceAll('&#37;', '%'))
    const [state, password] = ['state', 'password'].map((key) => link.searchParams.get(key) ?? '')
    await env.NOTION_SESSION!.getByName('session').finish(state, password)
}
