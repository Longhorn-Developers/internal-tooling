import { createAppAuth } from '@octokit/auth-app'
import { Octokit } from '@octokit/core'
import { paginateRest } from '@octokit/plugin-paginate-rest'
import { restEndpointMethods } from '@octokit/plugin-rest-endpoint-methods'
import { RequestError } from '@octokit/request-error'
import { ServiceError } from '../service'
import Env = Cloudflare.Env

// API names for repository roles; the GitHub UI calls `push` "Write"
export type RepoPermission = 'pull' | 'triage' | 'push' | 'maintain' | 'admin'

export class GitHubRateLimitError extends ServiceError {
    constructor(public readonly retryAfterSeconds: number) {
        super(
            'github',
            'GITHUB_RATE_LIMITED',
            true,
            `GitHub rate limit reached; retry after ${retryAfterSeconds} seconds`,
        )
    }
}

/**
 * Per-RPC pacing and backoff, not an account-wide quota counter.
 * No promises or timers cross RPC boundaries.
 */
class GitHubRequestGate {
    private nextWriteAt = 0
    private stopped?: GitHubRateLimitError

    constructor(
        private readonly now = Date.now,
        private readonly sleep = (ms: number) =>
            new Promise<void>((resolve) => setTimeout(resolve, ms)),
    ) {}

    get blocked() {
        return this.stopped !== undefined
    }

    async before(method: string) {
        if (this.stopped) throw this.stopped
        if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return
        const now = this.now()
        const start = Math.max(now, this.nextWriteAt)
        // Reserve before awaiting so concurrent calls in this RPC get distinct slots.
        this.nextWriteAt = start + 1000
        if (start > now) await this.sleep(start - now)
        if (this.stopped) throw this.stopped
    }

    observe(
        status: number,
        headers: Record<string, string | number | undefined>,
        message = '',
        graphqlErrors: Array<{ type?: string; message?: string }> = [],
    ) {
        const exhausted = Number(headers['x-ratelimit-remaining']) === 0
        const rejected =
            status === 429 ||
            (status === 403 &&
                (/rate.?limit|abuse/i.test(message) || exhausted || !!headers['retry-after'])) ||
            graphqlErrors.some(
                (e) => e.type === 'RATE_LIMITED' || /rate limit/i.test(e.message ?? ''),
            )
        if (!rejected && !exhausted) return
        const retry = Number(headers['retry-after']) || 0
        const reset = exhausted
            ? Math.ceil(Number(headers['x-ratelimit-reset']) - this.now() / 1000) + 1
            : 0
        this.stopped = new GitHubRateLimitError(
            Math.max(
                1,
                retry,
                Number.isFinite(reset) ? reset : 0,
                rejected && !retry && !reset ? 60 : 0,
            ),
        )
        // Preserve successful calls and partial GraphQL successes; stop the next request.
        if (rejected && status !== 200) throw this.stopped
    }
}
export type TeamRole = 'member' | 'maintainer'

export type GitHubErrorCode =
    | 'GITHUB_BAD_CREDENTIALS'
    | 'GITHUB_NOT_FOUND'
    | 'GITHUB_FORBIDDEN'
    | 'GITHUB_RATE_LIMITED'
    | 'GITHUB_VALIDATION_FAILED'
    | 'GITHUB_UNAVAILABLE'
    | 'GITHUB_ERROR'

const retryableCodes = new Set<GitHubErrorCode>([
    'GITHUB_RATE_LIMITED',
    'GITHUB_UNAVAILABLE',
    'GITHUB_ERROR',
])

function codeFor(status: number, message: string): GitHubErrorCode {
    if (status === 401) return 'GITHUB_BAD_CREDENTIALS'
    if (status === 404) return 'GITHUB_NOT_FOUND'
    if (status === 429 || (status === 403 && /rate limit/i.test(message))) {
        return 'GITHUB_RATE_LIMITED'
    }
    if (status === 403) return 'GITHUB_FORBIDDEN'
    if (status === 422) return 'GITHUB_VALIDATION_FAILED'
    if (status >= 500) return 'GITHUB_UNAVAILABLE'
    return 'GITHUB_ERROR'
}

export class GitHubError extends ServiceError {
    declare code: GitHubErrorCode

    constructor(
        public status: number,
        message: string,
    ) {
        const code = codeFor(status, message)
        super('github', code, retryableCodes.has(code), message)
    }
}

const lc = (value: string) => value.toLowerCase()

// Already-missing resources count as successfully removed.
const orNull = <T>(request: Promise<T>) =>
    request.catch((error) => {
        if (error instanceof GitHubError && error.status === 404) return null
        throw error
    })

// GraphQL snapshot and pagination

const PAGE_INFO = 'pageInfo { hasNextPage endCursor }'
const MEMBER_EDGES = `${PAGE_INFO} edges { role node { login } }`
const COLLABORATOR_EDGES = `edges {
  permission node { login }
  permissionSources { permission source { __typename ... on Repository { id } } }
}`

const TEAM_FIELDS = `fragment TeamFields on Team {
  id databaseId slug
  members(first: $page, membership: IMMEDIATE) { ${MEMBER_EDGES} }
  invitations(first: $page) { ${PAGE_INFO} nodes { invitee { login } } }
  repositories(first: $page) { ${PAGE_INFO} edges { permission node { name } } }
}`

const REPO_FIELDS = `fragment RepoFields on Repository {
  id name
  collaborators(first: $page, affiliation: DIRECT) { ${PAGE_INFO} ${COLLABORATOR_EDGES} }
}`

const SNAPSHOT = `query Snapshot($org: String!, $page: Int!) {
  organization(login: $org) {
    members: membersWithRole(first: $page) { ${MEMBER_EDGES} }
    pending: pendingMembers(first: 1) { totalCount }
    teams(first: $page) { ${PAGE_INFO} nodes { ...TeamFields } }
    repositories(first: $page) { ${PAGE_INFO} nodes { ...RepoFields } }
  }
}
${TEAM_FIELDS}
${REPO_FIELDS}`

const orgPage = (name: string, field: string, selection: string, fragments = '') =>
    `query ${name}($org: String!, $page: Int!, $after: String) {
  organization(login: $org) { c: ${field}(first: $page, after: $after) { ${PAGE_INFO} ${selection} } }
}
${fragments}`

const nodePage = (name: string, type: string, field: string, selection: string) =>
    `query ${name}($id: ID!, $page: Int!, $after: String) {
  node(id: $id) { ... on ${type} { c: ${field} { ${PAGE_INFO} ${selection} } } }
}`

const MORE = {
    orgMembers: orgPage('OrgMembers', 'membersWithRole', 'edges { role node { login } }'),
    orgTeams: orgPage('OrgTeams', 'teams', 'nodes { ...TeamFields }', TEAM_FIELDS),
    orgRepos: orgPage('OrgRepos', 'repositories', 'nodes { ...RepoFields }', REPO_FIELDS),
    teamMembers: nodePage(
        'TeamMembers',
        'Team',
        'members(first: $page, after: $after, membership: IMMEDIATE)',
        'edges { role node { login } }',
    ),
    teamInvites: nodePage(
        'TeamInvites',
        'Team',
        'invitations(first: $page, after: $after)',
        'nodes { invitee { login } }',
    ),
    teamRepos: nodePage(
        'TeamRepos',
        'Team',
        'repositories(first: $page, after: $after)',
        'edges { permission node { name } }',
    ),
    collaborators: nodePage(
        'RepoCollaborators',
        'Repository',
        'collaborators(first: $page, after: $after, affiliation: DIRECT)',
        COLLABORATOR_EDGES,
    ),
}

const fromGraphQL: Record<string, RepoPermission> = {
    ADMIN: 'admin',
    MAINTAIN: 'maintain',
    WRITE: 'push',
    TRIAGE: 'triage',
    TRIAGE_PLUS: 'triage',
    READ: 'pull',
}
const toGraphQL: Record<RepoPermission, string> = {
    admin: 'ADMIN',
    maintain: 'MAINTAIN',
    push: 'WRITE',
    triage: 'TRIAGE',
    pull: 'READ',
}

type Conn<T> = {
    pageInfo: { hasNextPage: boolean; endCursor: string | null }
    edges?: T[]
    nodes?: T[]
}
type MemberEdge = { role: string; node: { login: string } }
type RepoEdge = { permission: string; node: { name: string } }
type CollaboratorEdge = {
    permission: string
    node: { login: string }
    permissionSources: { permission: string; source: { __typename: string; id?: string } }[] | null
}
type GqlTeam = {
    id: string
    databaseId: number
    slug: string
    members: Conn<MemberEdge>
    invitations: Conn<{ invitee: { login: string } | null }> | null
    repositories: Conn<RepoEdge>
}
type GqlRepo = {
    id: string
    name: string
    collaborators: Conn<CollaboratorEdge> | null
}

const EMPTY = {
    pageInfo: { hasNextPage: false, endCursor: null },
    edges: undefined,
    nodes: undefined,
}

const statusOf = (type?: string) =>
    type === 'NOT_FOUND'
        ? 404
        : type === 'FORBIDDEN' || type === 'INSUFFICIENT_SCOPES'
          ? 403
          : type === 'RATE_LIMITED' || type === 'RATE_LIMIT'
            ? 429
            : 500

type OrgEntry = { role: 'admin' | 'member'; state: 'active' | 'pending' }
// Team roles are unknown after owner demotion or while an invitation is pending.
type TeamEntry = { role: TeamRole | null; state: 'active' | 'pending' }
type TeamState = {
    id: string
    dbId: number
    members: Map<string, TeamEntry>
    repos: Map<string, RepoPermission>
}
type RepoState = { id: string; name: string; direct: Map<string, RepoPermission> }
type Snapshot = {
    members: Map<string, OrgEntry>
    teams: Map<string, TeamState>
    repos: Map<string, RepoState>
}

export type TeamRepoGrant = { slug: string; repo: string; permission: RepoPermission }

// Per-RPC cap on GitHub calls, a guard against runaway loops rather than a Workers limit. GitHub's
// limits: an installation gets at least 5,000 REST requests and 5,000 GraphQL points per hour
// (more with 20+ repos/members, up to 12,500), plus secondary limits of 100 concurrent requests,
// 900 points/min per REST endpoint (writes cost 5), 80 content-creating requests/min and 500/hour.
// 500 calls is a tenth of the hourly minimum, far above what 50 fixes need, and leaves room for webhooks.
const CALL_BUDGET = 500
const HARD_CALL_BUDGET = 550
// Mutations per GraphQL request.
const BATCH = 50
const PAGE = 100

export class GitHubBudgetExceeded extends Error {
    constructor() {
        super('GitHub request budget exhausted; retry with a fresh snapshot')
    }
}

const ownerIn = (s: Snapshot, id: string) => {
    const m = s.members.get(id)
    return m?.state === 'active' && m.role === 'admin'
}

const GitHub = Octokit.plugin(paginateRest, restEndpointMethods)

// Share installation tokens across RPCs.
const auths = new Map<string, ReturnType<typeof createAppAuth>>()

/** Per-RPC snapshot; writes skip no-ops and update memory only after remote success. */
export class GitHubOrg {
    private readonly requestGate = new GitHubRequestGate()
    constructor(
        private readonly env: Env,
        private readonly pageSize = PAGE,
    ) {}

    private snap?: Snapshot
    private loading?: Promise<void>
    private accounts = new Map<string, number | null>() // login -> user ID; null means not found
    private batchGrants = true // false once GitHub refuses batched team grants
    private calls = 0
    /** Whether a write was sent (even if it failed), so this RPC may have changed GitHub. */
    wrote = false
    private roleIds?: Promise<Map<string, number>> // org role name -> ID
    private roleTeams = new Map<number, Promise<Set<string>>>() // role ID -> assigned team slugs

    private get org() {
        return this.env.GITHUB_ORG
    }

    private async state(): Promise<Snapshot> {
        this.loading ??= this.fetchSnapshot().catch((error) => {
            this.loading = undefined
            throw error
        })
        await this.loading
        return this.snap!
    }

    private lazy_octokit?: InstanceType<typeof GitHub>
    private get octokit() {
        if (this.lazy_octokit) return this.lazy_octokit

        const {
            GITHUB_APP_ID: appId,
            GITHUB_APP_INSTALLATION_ID: installationId,
            GITHUB_APP_PRIVATE_KEY: privateKey,
        } = this.env
        const key = `${appId}:${installationId}:${privateKey}`
        let auth = auths.get(key)
        if (!auth) auths.set(key, (auth = createAppAuth({ appId, privateKey, installationId })))

        const client = new GitHub({ authStrategy: () => auth, userAgent: 'lhd-membership-worker' })
        client.hook.before('request', async (options) => {
            await this.requestGate.before(options.method)
            if (this.calls >= HARD_CALL_BUDGET) throw new GitHubBudgetExceeded()
            this.calls++
            // GraphQL reads are POSTs too; only mutations write.
            if (options.method !== 'GET' && !(options['query'] ?? '').startsWith('query'))
                this.wrote = true
            options.headers['x-github-api-version'] = '2026-03-10'
        })
        client.hook.after('request', (response) => {
            // GitHub's error bodies aren't typed by Octokit.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            const data = response.data as { errors?: Array<{ type?: string; message?: string }> }
            this.requestGate.observe(response.status, response.headers, '', data?.errors)
        })
        client.hook.error('request', (error) => {
            if (error instanceof RequestError) {
                this.requestGate.observe(error.status, error.response?.headers ?? {}, error.message)
            }
            throw error instanceof RequestError
                ? new GitHubError(error.status, error.message)
                : error
        })
        this.lazy_octokit = client
        return client
    }

    get callsLeft() {
        return this.requestGate.blocked ? 0 : CALL_BUDGET - this.calls
    }

    // Reads reject partial results; batched writes inspect each mutation's errors.
    private async gql(
        query: string,
        variables: Record<string, unknown> = {},
    ): Promise<{ data: any; errors: any[] }> {
        try {
            return { data: await this.octokit.graphql<any>(query, variables), errors: [] }
        } catch (error: any) {
            if (error?.name !== 'GraphqlResponseError') throw error
            return { data: error.data ?? {}, errors: error.errors ?? [] }
        }
    }

    private async query(query: string, variables: Record<string, unknown> = {}, inOrg = true) {
        const { data, errors } = await this.gql(query, {
            ...(inOrg ? { org: this.org } : {}),
            page: this.pageSize,
            ...variables,
        })
        if (errors.length) {
            throw new GitHubError(
                statusOf(errors[0].type),
                errors.map((e: any) => e.message).join('; '),
            )
        }
        return data
    }

    private async drain<T>(
        first: Conn<T> | null | undefined,
        field: 'edges' | 'nodes',
        more: (after: string) => Promise<Conn<T> | null | undefined>,
    ): Promise<T[]> {
        let page = first ?? EMPTY
        const items = [...(page[field] ?? [])]
        while (page.pageInfo.hasNextPage && page.pageInfo.endCursor) {
            page = (await more(page.pageInfo.endCursor)) ?? EMPTY
            items.push(...(page[field] ?? []))
        }
        return items
    }

    private async fetchSnapshot(): Promise<void> {
        const { organization: o } = await this.query(SNAPSHOT)
        if (!o) throw new GitHubError(404, `Organization ${this.org} does not exist`)
        const s: Snapshot = { members: new Map(), teams: new Map(), repos: new Map() }

        const members = await this.drain<MemberEdge>(
            o.members,
            'edges',
            async (after) => (await this.query(MORE.orgMembers, { after })).organization.c,
        )
        for (const { role, node } of members) {
            s.members.set(lc(node.login), {
                role: role === 'ADMIN' ? 'admin' : 'member',
                state: 'active',
            })
        }

        const teams = await this.drain<GqlTeam>(
            o.teams,
            'nodes',
            async (after) => (await this.query(MORE.orgTeams, { after })).organization.c,
        )
        for (const t of teams) await this.ingestTeam(s, t)

        const repos = await this.drain<GqlRepo>(
            o.repositories,
            'nodes',
            async (after) => (await this.query(MORE.orgRepos, { after })).organization.c,
        )
        for (const r of repos) await this.ingestRepo(s, r)

        // invitations carry the role that pendingMembers doesn't
        if (o.pending.totalCount > 0) {
            const invitations = await this.octokit.paginate(
                this.octokit.rest.orgs.listPendingInvitations,
                {
                    org: this.org,
                    per_page: 100,
                },
            )
            for (const { login, role } of invitations) {
                if (login && !s.members.has(lc(login))) {
                    s.members.set(lc(login), {
                        role: role === 'admin' ? 'admin' : 'member',
                        state: 'pending',
                    })
                }
            }
        }
        this.snap = s
    }

    private async ingestTeam(s: Snapshot, t: GqlTeam) {
        const team: TeamState = {
            id: t.id,
            dbId: t.databaseId,
            members: new Map(),
            repos: new Map(),
        }
        const members = await this.drain<MemberEdge>(
            t.members,
            'edges',
            async (after) =>
                (await this.query(MORE.teamMembers, { id: t.id, after }, false)).node.c,
        )
        for (const { role, node } of members) {
            team.members.set(lc(node.login), {
                role: role === 'MAINTAINER' ? 'maintainer' : 'member',
                state: 'active',
            })
        }

        const invites = await this.drain<{ invitee: { login: string } | null }>(
            t.invitations,
            'nodes',
            async (after) =>
                (await this.query(MORE.teamInvites, { id: t.id, after }, false)).node.c,
        )
        for (const { invitee } of invites) {
            if (invitee) team.members.set(lc(invitee.login), { role: null, state: 'pending' })
        }

        const repos = await this.drain<RepoEdge>(
            t.repositories,
            'edges',
            async (after) => (await this.query(MORE.teamRepos, { id: t.id, after }, false)).node.c,
        )
        for (const { permission, node } of repos)
            team.repos.set(lc(node.name), fromGraphQL[permission] ?? 'pull')
        s.teams.set(t.slug, team)
    }

    private async ingestRepo(s: Snapshot, r: GqlRepo) {
        const repo: RepoState = { id: r.id, name: r.name, direct: new Map() }
        const collaborators = await this.drain<CollaboratorEdge>(
            r.collaborators,
            'edges',
            async (after) =>
                (await this.query(MORE.collaborators, { id: r.id, after }, false)).node.c,
        )
        for (const { permission, node, permissionSources } of collaborators) {
            const direct = permissionSources?.find(
                (p) => p.source['__typename'] === 'Repository' && p.source.id === r.id,
            )
            if (permissionSources && !direct) continue
            repo.direct.set(lc(node.login), fromGraphQL[direct?.permission ?? permission] ?? 'pull')
        }
        s.repos.set(lc(r.name), repo)
    }

    async ensureAccounts(logins: string[]): Promise<void> {
        await this.state()
        await this.lookup(logins)
    }

    private async lookup(logins: string[]): Promise<void> {
        const unknown = [...new Set(logins.map(lc))].filter(
            (login) => !this.snap?.members.has(login) && !this.accounts.has(login),
        )
        for (let i = 0; i < unknown.length; i += 50) {
            const chunk = unknown.slice(i, i + 50)
            const vars = chunk.map((_, n) => `$l${n}: String!`).join(', ')
            const fields = chunk
                .map((_, n) => `u${n}: user(login: $l${n}) { login databaseId }`)
                .join(' ')
            const { data, errors } = await this.gql(
                `query Accounts(${vars}) { ${fields} }`,
                Object.fromEntries(chunk.map((login, n) => [`l${n}`, login])),
            )
            const bad = errors.find((e: any) => e.type !== 'NOT_FOUND')
            if (bad) throw new GitHubError(statusOf(bad.type), bad.message)
            chunk.forEach((login, n) => this.accounts.set(login, data[`u${n}`]?.databaseId ?? null))
        }
    }

    // Snapshot access

    async exists(login: string): Promise<boolean> {
        const s = await this.state()
        await this.lookup([login])
        return s.members.has(lc(login)) || this.accounts.get(lc(login)) != null
    }

    async member(login: string) {
        return (await this.state()).members.get(lc(login))
    }

    async isOwner(login: string) {
        return ownerIn(await this.state(), lc(login))
    }

    async orgLogins(role: 'admin' | 'member') {
        const { members } = await this.state()
        return [...members]
            .filter(([, m]) => m.state === 'active' && m.role === role)
            .map(([login]) => login)
    }

    async pendingLogins() {
        const { members } = await this.state()
        return [...members].filter(([, m]) => m.state === 'pending').map(([login]) => login)
    }

    async team(slug: string) {
        return (await this.state()).teams.get(slug)
    }

    async teams() {
        return [...(await this.state()).teams.keys()]
    }

    async teamRepos(slug: string) {
        const s = await this.state()
        return [...(s.teams.get(slug)?.repos ?? [])].flatMap(([key, permission]) => {
            const repo = s.repos.get(key)
            return repo ? [{ name: repo.name, permission }] : []
        })
    }

    async repos() {
        return [...(await this.state()).repos.values()]
    }

    async collaborators(repo: string): Promise<ReadonlyMap<string, RepoPermission>> {
        return (await this.state()).repos.get(lc(repo))?.direct ?? new Map()
    }

    // Writes update the snapshot only after success.

    async setOrgRole(login: string, role: 'admin' | 'member'): Promise<void> {
        const s = await this.state()
        const id = lc(login)
        const current = s.members.get(id)
        if (!current) return this.invite(login, role, [])
        if (current.state === 'pending' || current.role === role) return

        const { data } = await this.octokit.rest.orgs.setMembershipForUser({
            org: this.org,
            username: login,
            role,
        })
        const isOwner = data.role === 'admin'
        s.members.set(id, { role: isOwner ? 'admin' : 'member', state: data.state })
        // owner team-role override
        for (const team of s.teams.values()) {
            const entry = team.members.get(id)
            if (entry?.state === 'active') entry.role = isOwner ? 'maintainer' : null
        }
    }

    /** Invitations carry the initial role and teams; changes wait until acceptance. */
    async invite(login: string, role: 'admin' | 'member', teamSlugs: string[]): Promise<void> {
        const s = await this.state()
        const id = lc(login)
        if (s.members.has(id)) return

        await this.lookup([login])
        const inviteeId = this.accounts.get(id)
        if (inviteeId == null) throw new GitHubError(404, `GitHub user ${login} does not exist`)

        const teams = teamSlugs.flatMap((slug) => (s.teams.has(slug) ? [s.teams.get(slug)!] : []))
        await this.octokit.rest.orgs.createInvitation({
            org: this.org,
            invitee_id: inviteeId,
            role: role === 'admin' ? 'admin' : 'direct_member',
            team_ids: teams.map((team) => team.dbId),
        })
        s.members.set(id, { role, state: 'pending' })
        for (const team of teams) team.members.set(id, { role: null, state: 'pending' })
    }

    async removeFromOrg(login: string): Promise<void> {
        const id = lc(login)
        if (this.snap && !this.snap.members.has(id)) return

        await orNull(
            this.octokit.rest.orgs.removeMembershipForUser({ org: this.org, username: login }),
        )
        if (!this.snap) return
        this.snap.members.delete(id)
        for (const team of this.snap.teams.values()) team.members.delete(id)
        for (const repo of this.snap.repos.values()) repo.direct.delete(id)
    }

    async setTeamMember(slug: string, login: string): Promise<void> {
        const s = await this.state()
        const id = lc(login)
        const team = s.teams.get(slug)
        if (!team) throw new GitHubError(404, `Team ${slug} does not exist`)
        const current = team.members.get(id)
        // Team changes wait for the org invitation to be accepted.
        if (s.members.get(id)?.state === 'pending') return
        if (current?.state === 'active' && (current.role === 'member' || ownerIn(s, id))) return

        const { data } = await this.octokit.rest.teams.addOrUpdateMembershipForUserInOrg({
            org: this.org,
            team_slug: slug,
            username: login,
            role: 'member',
        })
        team.members.set(id, { role: data.role, state: data.state })
        if (!s.members.has(id)) s.members.set(id, { role: 'member', state: 'pending' })
    }

    async removeTeamMember(slug: string, login: string): Promise<void> {
        const id = lc(login)
        const team = (await this.state()).teams.get(slug)
        if (!team?.members.has(id)) return

        await orNull(
            this.octokit.rest.teams.removeMembershipForUserInOrg({
                org: this.org,
                team_slug: slug,
                username: login,
            }),
        )
        team.members.delete(id)
    }

    async createTeam(
        name: string,
        slug: string,
        parentSlug?: string,
    ): Promise<{ slug: string; id: string }> {
        const s = await this.state()
        const existing = s.teams.get(slug)
        if (existing) return { slug, id: existing.id }

        const parent = parentSlug ? s.teams.get(parentSlug) : undefined
        if (parentSlug && !parent) throw new GitHubError(404, `Team ${parentSlug} does not exist`)

        const { data } = await this.octokit.rest.teams.create({
            org: this.org,
            name,
            privacy: 'closed',
            parent_team_id: parent?.dbId,
        })
        s.teams.set(data.slug, {
            id: data.node_id,
            dbId: data.id,
            members: new Map(),
            repos: new Map(),
        })
        return { slug: data.slug, id: data.node_id }
    }

    async deleteTeam(slug: string): Promise<void> {
        const s = await this.state()
        if (!s.teams.has(slug)) return

        await orNull(this.octokit.rest.teams.deleteInOrg({ org: this.org, team_slug: slug }))
        s.teams.delete(slug)
    }

    /** An org role and the teams it is directly assigned to; undefined if the org has no such role. */
    async orgRole(name: string): Promise<{ id: number; teams: Set<string> } | undefined> {
        const roleIds = (this.roleIds ??= this.octokit.rest.orgs
            .listOrgRoles({ org: this.org })
            .then(
                ({ data }) =>
                    new Map((data.roles ?? []).map((role) => [lc(role.name), Number(role.id)])),
            )
            .catch((error) => {
                this.roleIds = undefined
                throw error
            }))
        const id = (await roleIds).get(lc(name))
        if (id === undefined) return undefined

        let teams = this.roleTeams.get(id)
        if (!teams) {
            teams = this.octokit
                .paginate(this.octokit.rest.orgs.listOrgRoleTeams, {
                    org: this.org,
                    role_id: id,
                    per_page: this.pageSize,
                })
                .then(
                    (items) =>
                        new Set(
                            items.filter((t) => t.assignment !== 'indirect').map((t) => t.slug),
                        ),
                )
                .catch((error) => {
                    this.roleTeams.delete(id)
                    throw error
                })
            this.roleTeams.set(id, teams)
        }
        return { id, teams: await teams }
    }

    async setTeamOrgRole(slug: string, roleName: string): Promise<void> {
        const role = await this.orgRole(roleName)
        if (!role) throw new GitHubError(404, `Organization role ${roleName} does not exist`)
        if (role.teams.has(slug)) return

        await this.octokit.rest.orgs.assignTeamToOrgRole({
            org: this.org,
            team_slug: slug,
            role_id: role.id,
        })
        role.teams.add(slug)
    }

    async removeTeamRepo(slug: string, repo: string): Promise<void> {
        const team = (await this.state()).teams.get(slug)
        if (!team?.repos.has(lc(repo))) return

        await orNull(
            this.octokit.rest.teams.removeRepoInOrg({
                org: this.org,
                team_slug: slug,
                owner: this.org,
                repo,
            }),
        )
        team.repos.delete(lc(repo))
    }

    /** Last grant per target wins; ordered errors, null for success or superseded input. */
    async setTeamRepos(grants: TeamRepoGrant[]): Promise<(Error | null)[]> {
        const s = await this.state()
        const results: (Error | null)[] = grants.map(() => null)
        const todo: number[] = []
        const last = new Map<string, number>()
        const key = (g: TeamRepoGrant) => `${g.slug}/${lc(g.repo)}`
        grants.forEach((grant, i) => last.set(key(grant), i))
        grants.forEach(({ slug, repo, permission }, i) => {
            if (last.get(key(grants[i])) !== i) return
            const team = s.teams.get(slug)
            if (!team || !s.repos.has(lc(repo))) {
                results[i] = new GitHubError(
                    404,
                    `Team ${slug} or repository ${repo} does not exist`,
                )
            } else if (team.repos.get(lc(repo)) !== permission) todo.push(i)
        })

        const apply = (i: number) =>
            s.teams.get(grants[i].slug)!.repos.set(lc(grants[i].repo), grants[i].permission)
        const viaRest = async (i: number) => {
            const { slug, repo, permission } = grants[i]
            try {
                await this.octokit.rest.teams.addOrUpdateRepoPermissionsInOrg({
                    org: this.org,
                    team_slug: slug,
                    owner: this.org,
                    repo,
                    permission,
                })
                apply(i)
            } catch (error) {
                results[i] = error instanceof Error ? error : new Error(String(error))
            }
        }

        for (let from = 0; from < todo.length; from += BATCH) {
            const batch = todo.slice(from, from + BATCH)
            if (!this.batchGrants) {
                for (const i of batch) await viaRest(i)
                continue
            }
            const fields = batch.map((i, n) => {
                const { slug, repo, permission } = grants[i]
                const input = {
                    repositoryId: s.repos.get(lc(repo))!.id,
                    teamIds: [s.teams.get(slug)!.id],
                    permission: toGraphQL[permission],
                }
                return `m${n}: updateTeamsRepository(input: {repositoryId: ${JSON.stringify(input.repositoryId)}, teamIds: ${JSON.stringify(input.teamIds)}, permission: ${input.permission}}) { clientMutationId }`
            })
            let data: any
            let errors: any[] = []
            try {
                ;({ data, errors } = await this.gql(`mutation Grants { ${fields.join(' ')} }`))
            } catch (error) {
                if (
                    error instanceof GitHubError &&
                    error.status === 403 &&
                    error.code !== 'GITHUB_RATE_LIMITED'
                ) {
                    this.batchGrants = false
                    for (const i of batch) await viaRest(i)
                    continue
                }
                const failure = error instanceof Error ? error : new Error(String(error))
                for (const i of batch) results[i] = failure
                continue
            }
            for (const [n, i] of batch.entries()) {
                const aliasErrors = errors.filter((e: any) => !e.path || e.path[0] === `m${n}`)
                if (data?.[`m${n}`] && !aliasErrors.length) apply(i)
                else if (aliasErrors.some((e: any) => statusOf(e.type) === 429)) {
                    results[i] = new GitHubError(
                        429,
                        aliasErrors.map((e: any) => e.message).join('; '),
                    )
                } else {
                    this.batchGrants = false
                    await viaRest(i)
                }
            }
        }
        return results
    }

    async removeDirect(repo: string, login: string): Promise<void> {
        const id = lc(login)
        const state = (await this.state()).repos.get(lc(repo))
        if (!state?.direct.has(id)) return

        await this.octokit.rest.repos.removeCollaborator({ owner: this.org, repo, username: login })
        state.direct.delete(id)
    }
}
