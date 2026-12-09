// Notion settings, until they are in .dev.vars / the dashboard and `pnpm run cf-typegen`
// generates them. Delete this file then: the generated declarations would conflict with it.
declare namespace Cloudflare {
    interface Env {
        NOTION_TOKEN_V2: string // secret: the portal admin account's token_v2 cookie
        NOTION_SPACE_ID: string
        NOTION_USER_ID: string // the portal admin account's Notion user ID
        NOTION_CLIENT_VERSION?: string
        NOTION_EXEC_TEAMSPACE?: string // defaults to "Exec"
    }
}
