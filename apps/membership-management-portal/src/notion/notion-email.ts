import PostalMime from 'postal-mime'
import Env = Cloudflare.Env

/**
 * Mail Email Routing delivers to NOTION_SERVICE_EMAIL. A login email's code is all NotionSession
 * needs (it kept the rest when it asked for the email); anything else is dropped. A forged code
 * can't plant someone else's session: NotionSession only keeps one for the service account.
 */
export async function handleNotionEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
    if (message.to.toLowerCase() !== env.NOTION_SERVICE_EMAIL.toLowerCase())
        return message.setReject('Unknown address')

    const { html = '', text = '' } = await PostalMime.parse(message.raw)
    // The code is the text part's first line, and the password in the HTML part's login link.
    const line = /^\s*([A-Za-z0-9]{4,12})\s*$/m.exec(text.split('\n', 1)[0])?.[1]
    const href = /href="https:\/\/[\w.-]*notion\.(?:com|so)\/loginwithemail\?([^"]+)"/.exec(html)
    const linked = new URLSearchParams(
        href?.[1]
            .replaceAll('&amp;', '&')
            .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code))),
    ).get('password')
    const code = line ?? linked
    if (!code)
        return console.error(
            `Notion login: dropped an email from ${message.from}: no login code in it`,
        )
    // Never the code (or the subject, which may hold it): it signs in as the service account.
    console.log(
        `Notion login: the email has a ${code.length}-character code (from the ${line ? 'text' : 'link'}${line && linked && line !== linked ? "; the link's differs" : ''})`,
    )
    await env.NOTION_SESSION!.getByName('session').finish(code)
}
