import { ServiceError } from '../service'
import Env = Cloudflare.Env

export const SERVICE = 'linear'

const ENDPOINT = 'https://api.linear.app/graphql'

export type LinearUser = {
    id: string
    email: string
    name: string
    active: boolean // false once suspended
    admin: boolean
    owner: boolean
    isMe: boolean // the account the API key belongs to
}
export type LinearTeam = { id: string; name: string; key: string; retiredAt: string | null }
export type LinearMembership = { id: string; teamId: string; userId: string }
export type LinearInvite = {
    id: string
    email: string
    acceptedAt: string | null
    expiresAt: string | null
}
/** The only roles this service ever sets. */
export type LinearRole = 'admin' | 'user'

type Connection<N> = { nodes: N[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }

const USER_FIELDS = 'id email name active admin owner isMe'
const PAGE_INFO = 'pageInfo { hasNextPage endCursor }'

/**
 * Every GraphQL document this service sends. Exported so a test can check them against
 * Linear's published schema.
 */
export const DOCUMENTS = {
    viewer: `query Viewer { viewer { ${USER_FIELDS} organization { subscription { type } } } }`,
    users: `
        query Users($after: String) {
            users(first: 100, after: $after, includeDisabled: true) {
                nodes { ${USER_FIELDS} }
                ${PAGE_INFO}
            }
        }`,
    teams: `
        query Teams($after: String) {
            teams(first: 100, after: $after) {
                nodes { id name key retiredAt }
                ${PAGE_INFO}
            }
        }`,
    memberships: `
        query Memberships($after: String) {
            teamMemberships(first: 100, after: $after) {
                nodes { id user { id } team { id } }
                ${PAGE_INFO}
            }
        }`,
    invites: `
        query Invites($after: String) {
            organizationInvites(first: 100, after: $after) {
                nodes { id email acceptedAt expiresAt }
                ${PAGE_INFO}
            }
        }`,
    createTeam: `
        mutation CreateTeam($name: String!) {
            teamCreate(input: { name: $name }) { success team { id name key retiredAt } }
        }`,
    setDefaultTeam: `
        mutation SetDefaultTeam($id: String!) {
            teamUpdate(id: $id, input: { joinByDefault: true }) { success }
        }`,
    deleteTeam: `mutation DeleteTeam($id: String!) { teamDelete(id: $id) { success } }`,
    addMember: `
        mutation AddMember($teamId: String!, $userId: String!) {
            teamMembershipCreate(input: { teamId: $teamId, userId: $userId }) {
                success
                teamMembership { id user { id } team { id } }
            }
        }`,
    removeMember: `
        mutation RemoveMember($id: String!) { teamMembershipDelete(id: $id) { success } }`,
    suspendUser: `mutation SuspendUser($id: String!) { userSuspend(id: $id) { success } }`,
    unsuspendUser: `mutation UnsuspendUser($id: String!) { userUnsuspend(id: $id) { success } }`,
    changeRole: `
        mutation ChangeRole($id: String!, $role: UserRoleType!) {
            userChangeRole(id: $id, role: $role) { success }
        }`,
    invite: `
        mutation Invite($email: String!, $teamIds: [String!]) {
            organizationInviteCreate(input: { email: $email, teamIds: $teamIds }) {
                success
                organizationInvite { id email acceptedAt expiresAt }
            }
        }`,
    cancelInvite: `
        mutation CancelInvite($id: String!) { organizationInviteDelete(id: $id) { success } }`,
}

type GraphQLError = {
    message: string
    extensions?: { code?: string; type?: string; userPresentableMessage?: string }
}
type GraphQLResponse<T> = { data?: T | null; errors?: GraphQLError[] }

type MembershipNode = { id: string; user: { id: string }; team: { id: string } }

const toMembership = (node: MembershipNode): LinearMembership => ({
    id: node.id,
    userId: node.user.id,
    teamId: node.team.id,
})

/** Whether a failed delete only means the thing was already gone. */
const isGone = (e: unknown) =>
    e instanceof ServiceError &&
    (e.code === 'LINEAR_NOT_FOUND' || /not found|does not exist/i.test(e.message))

/**
 * Typed wrapper over Linear's GraphQL API: one method per thing the service needs, nothing about
 * D1 teams or who belongs where. Requests are stateless (the API key is sent on each one), so there's
 * no session to cache. Failures throw ServiceError.
 */
export class LinearApi {
    private keyRejected = false

    /** Whether a mutation has (or may have) gone through in this RPC. */
    wrote = false

    // One per RPC, like the service that owns it.
    constructor(private readonly env: Env) {}

    /**
     * One request, with anything it throws turned into a ServiceError. A rate-limited request never ran,
     * so it can be retried once; any other retryable failure is retried only for reads, because a
     * mutation that failed in transit may still have gone through.
     */
    private async request<T>(
        document: string,
        variables: Record<string, unknown> = {},
        retry = true,
    ): Promise<T> {
        // Repeated bad keys only add noise (and rate-limit pressure), so stop after the first
        if (this.keyRejected) {
            throw new ServiceError(
                SERVICE,
                'LINEAR_UNAUTHORIZED',
                false,
                'The Linear API key was rejected',
            )
        }
        const isRead = document.trimStart().startsWith('query')
        try {
            const data = await this.send<T>(document, variables)
            if (!isRead) this.wrote = true
            return data
        } catch (e) {
            // A mutation that failed in transit (not rejected, not rate limited) may still have applied
            if (
                !isRead &&
                e instanceof ServiceError &&
                e.retryable &&
                e.code !== 'LINEAR_RATELIMITED'
            ) {
                this.wrote = true
            }
            if (
                retry &&
                e instanceof ServiceError &&
                e.retryable &&
                (isRead || e.code === 'LINEAR_RATELIMITED')
            ) {
                await new Promise((resolve) => setTimeout(resolve, 1500))
                return this.request<T>(document, variables, false)
            }
            throw e
        }
    }

    private async send<T>(document: string, variables: Record<string, unknown>): Promise<T> {
        const key = this.env.LINEAR_API_KEY?.trim()
        if (!key) {
            throw new ServiceError(
                SERVICE,
                'LINEAR_UNAUTHORIZED',
                false,
                'LINEAR_API_KEY is not set',
            )
        }
        let res: Response
        try {
            res = await fetch(ENDPOINT, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    // Personal API keys are sent as-is; OAuth tokens as a bearer token
                    Authorization: key.startsWith('lin_oauth_') ? `Bearer ${key}` : key,
                    'User-Agent': 'lhd-membership-worker',
                },
                body: JSON.stringify({ query: document, variables }),
            })
        } catch (e) {
            throw new ServiceError(
                SERVICE,
                'LINEAR_NETWORK',
                true,
                e instanceof Error ? e.message : String(e),
            )
        }

        // Linear reports most failures as a 200 (or 400) with an `errors` list
        const body = await res.json<GraphQLResponse<T>>().catch(() => null)
        const error = body?.errors?.[0]
        const code = (error?.extensions?.code ?? error?.extensions?.type ?? '')
            .toUpperCase()
            .replace(/\W+/g, '_')

        if (res.status === 401 || code === 'AUTHENTICATION_ERROR') {
            this.keyRejected = true
            throw new ServiceError(
                SERVICE,
                'LINEAR_UNAUTHORIZED',
                false,
                error?.message ?? 'The Linear API key was rejected',
            )
        }
        if (res.status === 429 || code.includes('RATELIMIT')) {
            throw new ServiceError(
                SERVICE,
                'LINEAR_RATELIMITED',
                true,
                error?.message ?? 'Linear is rate limiting this key',
            )
        }
        if (res.status === 403 || code === 'FORBIDDEN') {
            throw new ServiceError(
                SERVICE,
                'LINEAR_FORBIDDEN',
                false,
                error?.message ?? 'The Linear API key does not have the required permissions',
            )
        }
        if (!res.ok || error || !body?.data) {
            throw new ServiceError(
                SERVICE,
                code ? `LINEAR_${code}` : `LINEAR_HTTP_${res.status}`,
                res.status >= 500, // retrying can work without changing anything
                error?.extensions?.userPresentableMessage ??
                    error?.message ??
                    `Linear returned ${res.status}`,
            )
        }
        return body.data
    }

    /** Every page of a connection. */
    private async paged<N>(document: string, key: string): Promise<N[]> {
        const all: N[] = []
        let after: string | undefined
        for (;;) {
            const data = await this.request<Record<string, Connection<N>>>(document, { after })
            const page = data[key]
            all.push(...page.nodes)
            if (!page.pageInfo.hasNextPage) return all
            const cursor = page.pageInfo.endCursor
            if (!cursor || cursor === after) {
                throw new ServiceError(
                    SERVICE,
                    'INCOMPLETE_PAGES',
                    true,
                    `Linear ${key} pagination stalled`,
                )
            }
            after = cursor
        }
    }

    private ensure(payload: { success: boolean }, action: string) {
        if (!payload.success) {
            throw new ServiceError(SERVICE, 'LINEAR_REJECTED', false, `Linear did not ${action}`)
        }
    }

    /** Runs `fn`; false if it only failed because the thing was already gone. */
    private async unlessGone(fn: () => Promise<void>): Promise<boolean> {
        try {
            await fn()
            return true
        } catch (e) {
            if (isGone(e)) return false
            throw e
        }
    }

    // ---------- Reading the workspace ----------

    /** The account the API key belongs to. */
    async viewer() {
        type Viewer = LinearUser & { organization: { subscription: { type: string } | null } }
        return (await this.request<{ viewer: Viewer }>(DOCUMENTS.viewer)).viewer
    }

    /** Every user, suspended ones included. */
    users(): Promise<LinearUser[]> {
        return this.paged(DOCUMENTS.users, 'users')
    }

    /** Active (unarchived) teams. */
    teams(): Promise<LinearTeam[]> {
        return this.paged(DOCUMENTS.teams, 'teams')
    }

    async memberships(): Promise<LinearMembership[]> {
        const nodes = await this.paged<MembershipNode>(DOCUMENTS.memberships, 'teamMemberships')
        return nodes.map(toMembership)
    }

    /** Pending and accepted invites. */
    invites(): Promise<LinearInvite[]> {
        return this.paged(DOCUMENTS.invites, 'organizationInvites')
    }

    // ---------- Teams ----------

    /** Creates a team (Linear picks its key). The account the API key belongs to becomes a member. */
    async createTeam(name: string): Promise<LinearTeam> {
        const { teamCreate } = await this.request<{
            teamCreate: { success: boolean; team: LinearTeam | null }
        }>(DOCUMENTS.createTeam, { name })
        this.ensure(teamCreate, 'create the team')
        if (!teamCreate.team) {
            throw new ServiceError(SERVICE, 'LINEAR_REJECTED', false, 'Linear created no team')
        }
        return teamCreate.team
    }

    async setDefaultTeam(id: string): Promise<void> {
        const { teamUpdate } = await this.request<{ teamUpdate: { success: boolean } }>(
            DOCUMENTS.setDefaultTeam,
            { id },
        )
        this.ensure(teamUpdate, 'set the default team')
    }

    /** Archives a team; Linear deletes it for good after 30 days, and `teamUnarchive` can undo it before then. */
    async deleteTeam(teamId: string): Promise<boolean> {
        return this.unlessGone(async () => {
            const { teamDelete } = await this.request<{ teamDelete: { success: boolean } }>(
                DOCUMENTS.deleteTeam,
                { id: teamId },
            )
            this.ensure(teamDelete, 'delete the team')
        })
    }

    // ---------- Team memberships ----------

    async addMember(teamId: string, userId: string): Promise<LinearMembership> {
        const { teamMembershipCreate } = await this.request<{
            teamMembershipCreate: { success: boolean; teamMembership: MembershipNode | null }
        }>(DOCUMENTS.addMember, { teamId, userId })
        this.ensure(teamMembershipCreate, 'add the team member')
        if (!teamMembershipCreate.teamMembership) {
            throw new ServiceError(SERVICE, 'LINEAR_REJECTED', false, 'Linear added no member')
        }
        return toMembership(teamMembershipCreate.teamMembership)
    }

    /** False if the membership was already gone. Linear refuses to remove someone from their last team. */
    removeMember(membershipId: string): Promise<boolean> {
        return this.unlessGone(async () => {
            const { teamMembershipDelete } = await this.request<{
                teamMembershipDelete: { success: boolean }
            }>(DOCUMENTS.removeMember, { id: membershipId })
            this.ensure(teamMembershipDelete, 'remove the team member')
        })
    }

    // ---------- Users ----------

    async suspendUser(userId: string) {
        const { userSuspend } = await this.request<{ userSuspend: { success: boolean } }>(
            DOCUMENTS.suspendUser,
            { id: userId },
        )
        this.ensure(userSuspend, 'suspend the user')
    }

    async unsuspendUser(userId: string) {
        const { userUnsuspend } = await this.request<{ userUnsuspend: { success: boolean } }>(
            DOCUMENTS.unsuspendUser,
            { id: userId },
        )
        this.ensure(userUnsuspend, 'unsuspend the user')
    }

    async changeRole(userId: string, role: LinearRole) {
        const { userChangeRole } = await this.request<{ userChangeRole: { success: boolean } }>(
            DOCUMENTS.changeRole,
            { id: userId, role },
        )
        this.ensure(userChangeRole, 'change the role')
    }

    // ---------- Invites ----------

    /** Invites an email to the workspace as a regular member who joins `teamIds` on accepting. Errors if they're already in it or already invited. */
    async invite(email: string, teamIds: string[]): Promise<LinearInvite> {
        const { organizationInviteCreate } = await this.request<{
            organizationInviteCreate: { success: boolean; organizationInvite: LinearInvite | null }
        }>(DOCUMENTS.invite, { email, teamIds })
        this.ensure(organizationInviteCreate, 'send the invite')
        if (!organizationInviteCreate.organizationInvite) {
            throw new ServiceError(SERVICE, 'LINEAR_REJECTED', false, 'Linear sent no invite')
        }
        return organizationInviteCreate.organizationInvite
    }

    /** False if the invite was already gone. */
    cancelInvite(inviteId: string): Promise<boolean> {
        return this.unlessGone(async () => {
            const { organizationInviteDelete } = await this.request<{
                organizationInviteDelete: { success: boolean }
            }>(DOCUMENTS.cancelInvite, { id: inviteId })
            this.ensure(organizationInviteDelete, 'cancel the invite')
        })
    }
}
