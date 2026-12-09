// Notion settings. The first three match what cf-typegen generates from .dev.vars, so they are
// harmless once it does. The optional ones are never generated unless added to .dev.vars; if you
// add one there, delete it here or the declarations conflict.
declare namespace Cloudflare {
    interface Env {
        NOTION_TOKEN_V2: string // secret: the portal admin account's token_v2 cookie
        NOTION_USER_ID: string // the portal admin account's Notion user ID
        NOTION_SPACE_ID: string
        NOTION_CLIENT_VERSION?: string // defaults to the version notion-api.ts was built against
        NOTION_EXEC_TEAMSPACE?: string // defaults to "Exec"
        NOTION_ADD_ONLY?: string // "true": never remove, demote or archive anything
    }
}
