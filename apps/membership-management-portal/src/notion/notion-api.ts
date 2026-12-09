import { ServiceError } from '../service'

// Notion's public API can't manage members, so this calls the private endpoints its web app
// uses (POST app.notion.com/api/v3/<endpoint>), authenticated as a workspace admin by that
// account's token_v2 session cookie. They're undocumented and can change without notice;
// see .notion-api-endpoints.md for what each one was observed to do.
export type NotionEnv = {
    NOTION_TOKEN_V2: string // secret: the portal admin account's token_v2 cookie
    NOTION_SPACE_ID: string // workspace ID
    NOTION_USER_ID: string // the portal admin account's Notion user ID
    NOTION_CLIENT_VERSION?: string // web client version; some calls fail without one
}

const BASE = 'https://app.notion.com/api/v3'
// Observed 2026-11-23. Notion may start rejecting an old version: override it in the env.
const DEFAULT_CLIENT_VERSION = '23.13.20261123.1748'
const MAX_RETRY_WAIT_MS = 10_000

// "owner" is the only full-member role on the Free plan; "member" needs Plus.
export type WorkspaceRole = 'owner' | 'member' | 'restricted_member' | 'membership_admin'
export type TeamspaceRole = 'owner' | 'member'
export type AccessLevel = 'default' | 'open' | 'closed' | 'private'

export type NotionErrorCode =
    | 'NOTION_SESSION_EXPIRED'
    | 'NOTION_FORBIDDEN'
    | 'NOTION_NOT_FOUND'
    | 'NOTION_VALIDATION_FAILED'
    | 'NOTION_RATE_LIMITED'
    | 'NOTION_UNAVAILABLE'
    | 'NOTION_ERROR'

const retryableCodes = new Set<NotionErrorCode>([
    'NOTION_RATE_LIMITED',
    'NOTION_UNAVAILABLE',
    'NOTION_ERROR',
])

function codeFor(status: number, name: string, message: string): NotionErrorCode {
    // A logged-out, expired or mismatched session all come back as this 401.
    if (status === 401) return 'NOTION_SESSION_EXPIRED'
    if (status === 403) return 'NOTION_FORBIDDEN'
    if (status === 429) return 'NOTION_RATE_LIMITED'
    if (status >= 500) return 'NOTION_UNAVAILABLE'
    if (status === 400 && /not found|does not exist/i.test(message)) return 'NOTION_NOT_FOUND'
    if (status === 400 || /ValidationError/.test(name)) return 'NOTION_VALIDATION_FAILED'
    return 'NOTION_ERROR'
}

export class NotionError extends ServiceError {
    declare code: NotionErrorCode

    constructor(
        public status: number,
        message: string,
        public notionName = '', // Notion's error name, e.g. "UnauthorizedError"
    ) {
        const code = codeFor(status, notionName, message)
        super('notion', code, retryableCodes.has(code), message)
    }
}

// Already-missing things count as successfully removed.
const orDone = (request: Promise<unknown>) =>
    request.then(
        () => undefined,
        (error) => {
            if (error instanceof NotionError && error.code === 'NOTION_NOT_FOUND') return
            throw error
        },
    )

const lc = (value: string) => value.toLowerCase()

export type WorkspaceMember = { userId: string; role: WorkspaceRole; emails: string[] }

export type Teamspace = {
    id: string
    name: string
    archived: boolean
    accessLevel: AccessLevel
    isDefault: boolean
}

export type PermissionGroup = { id: string; name: string }

type Members = { byId: Map<string, WorkspaceMember>; byEmail: Map<string, string> }

// Response shapes, as far as this client reads them.
type VisibleUsers = {
    users?: { userId: string; membershipType: WorkspaceRole; aliases?: string[] }[]
}
type TeamsV2 = {
    teams?: {
        id: string
        type: 'Joined' | 'UnjoinedActive' | 'Archived'
        title: string
        accessLevel: AccessLevel
        isDefaultTeam: boolean
    }[]
}
type EntitiesInTeam = {
    entities?: { entity_type: string; user_id?: string; type: TeamspaceRole }[]
}
type FoundUser = { value?: { value?: { id: string } } }
type GroupsPage = {
    groups?: { groupId: string; name: string }[]
    hasNextPage?: boolean
    nextCursor?: { offset: number }
}
type GroupMembers = { groupUsersMap?: Record<string, { userIds: string[] }> }
type NotionErrorBody = { name?: string; debugMessage?: string; message?: string }

type Operation = {
    pointer: { table: string; id: string; spaceId: string }
    path: string[]
    command: 'update' | 'setPermissionItem'
    args: Record<string, unknown>
}

/**
 * One workspace, per RPC. Reads load lazily and are cached; writes skip no-ops and update the
 * cache only after Notion accepts them. Removals of things already gone succeed quietly.
 */
export class NotionWorkspace {
    constructor(
        private readonly env: NotionEnv,
        private readonly fetcher: typeof fetch = fetch,
    ) {}

    private membersLoad?: Promise<Members>
    private teamsLoad?: Promise<Map<string, Teamspace>>
    private teamMembersLoad = new Map<string, Promise<Map<string, TeamspaceRole>>>()
    private groupsLoad?: Promise<Map<string, PermissionGroup>>
    private groupMembersLoad = new Map<string, Promise<Set<string>>>()
    private accounts = new Map<string, string | null>() // email -> user ID; null means no account

    private get spaceId() {
        return this.env.NOTION_SPACE_ID
    }

    private async call<T>(endpoint: string, body: unknown, retry = true): Promise<T> {
        const { NOTION_TOKEN_V2: token, NOTION_USER_ID: actor } = this.env
        let res: Response
        try {
            res = await this.fetcher(`${BASE}/${endpoint}`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'notion-client-version':
                        this.env.NOTION_CLIENT_VERSION || DEFAULT_CLIENT_VERSION,
                    // Without the acting account, requests outside a browser come back 401.
                    'x-notion-active-user-header': actor,
                    'x-notion-space-id': this.spaceId,
                    cookie: `token_v2=${token}; notion_user_id=${actor}`,
                    'user-agent': 'lhd-membership-worker',
                },
                body: JSON.stringify(body),
            })
        } catch (error) {
            throw new NotionError(503, `Notion request failed: ${String(error)}`)
        }

        if (res.ok) {
            // Unchecked on purpose: callers pass the observed response shape as T.
            return res.json<T>()
        }

        const retryAfter = Number(res.headers.get('retry-after'))
        if ((res.status === 429 || res.status >= 500) && retry) {
            const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000
            await new Promise((r) => setTimeout(r, Math.min(wait, MAX_RETRY_WAIT_MS)))
            return this.call<T>(endpoint, body, false)
        }

        // Notion errors are { name, debugMessage, message }; fall back if the body is anything else.
        const raw: unknown = await res.json().catch(() => null)
        const field = (key: keyof NotionErrorBody) =>
            typeof raw === 'object' && raw !== null && key in raw
                ? String(Reflect.get(raw, key))
                : ''
        throw new NotionError(
            res.status,
            field('debugMessage') ||
                field('message') ||
                `Notion returned ${res.status} for ${endpoint}`,
            field('name'),
        )
    }

    private saveTransaction(userAction: string, operations: Operation[]): Promise<unknown> {
        return this.call('saveTransactionsFanout', {
            requestId: crypto.randomUUID(),
            transactions: [
                {
                    id: crypto.randomUUID(),
                    spaceId: this.spaceId,
                    debug: { userAction },
                    operations,
                },
            ],
        })
    }

    private teamPointer(teamId: string) {
        return { table: 'team', id: teamId, spaceId: this.spaceId }
    }

    // Workspace members

    private members(): Promise<Members> {
        this.membersLoad ??= this.loadMembers().catch((error) => {
            this.membersLoad = undefined
            throw error
        })
        return this.membersLoad
    }

    private async loadMembers(): Promise<Members> {
        const { users = [] } = await this.call<VisibleUsers>('getVisibleUsers', {
            spaceId: this.spaceId,
        })
        // A workspace the account can't see returns an empty list rather than an error.
        if (!users.some((user) => user.userId === this.env.NOTION_USER_ID)) {
            throw new NotionError(
                403,
                `The portal account is not a member of workspace ${this.spaceId}; check NOTION_SPACE_ID and NOTION_USER_ID`,
            )
        }
        const members: Members = { byId: new Map(), byEmail: new Map() }
        for (const { userId, membershipType, aliases = [] } of users) {
            members.byId.set(userId, { userId, role: membershipType, emails: aliases })
            for (const email of aliases) members.byEmail.set(lc(email), userId)
        }
        return members
    }

    async workspaceMembers(): Promise<WorkspaceMember[]> {
        return [...(await this.members()).byId.values()]
    }

    async workspaceMember(userId: string): Promise<WorkspaceMember | undefined> {
        return (await this.members()).byId.get(userId)
    }

    /** The user ID of a Notion account, or null if the email has none. Creates nothing. */
    async findUserId(email: string): Promise<string | null> {
        const key = lc(email)
        const member = (await this.members()).byEmail.get(key)
        if (member) return member
        if (!this.accounts.has(key)) {
            const found = await this.call<FoundUser>('findUser', { email })
            this.accounts.set(key, found.value?.value?.id ?? null)
        }
        return this.accounts.get(key) ?? null
    }

    /**
     * The user ID for an email, creating a placeholder account if it has none. Notion emails
     * them to sign up when they're added to the workspace.
     */
    async userIdFor(email: string): Promise<string> {
        const existing = await this.findUserId(email)
        if (existing) return existing

        const { userId } = await this.call<{ userId: string }>('createEmailUser', {
            email,
            preferredLocaleOrigin: 'inferred_from_inviter',
            preferredLocale: 'en-US',
        })
        this.accounts.set(lc(email), userId)
        return userId
    }

    /** Adds a user to the workspace right away; there's no invitation to accept. */
    async addToWorkspace(userId: string, role: WorkspaceRole = 'owner'): Promise<void> {
        const members = await this.members()
        if (members.byId.has(userId)) return

        // The web app sends both: the invite record (Notion's email), then the membership.
        await this.call('inviteGuestsToSpace', {
            action: 'create_invites',
            spaceId: this.spaceId,
            target: { table: 'space', id: this.spaceId },
            invitees: [{ userId, role: 'editor' }],
            flowId: crypto.randomUUID(),
            message: '',
            origin: 'space_settings_add_members',
        })
        await this.call('addMembersToSpace', {
            spaceId: this.spaceId,
            userIds: [userId],
            membershipType: role,
            billingExempt: false,
        })
        members.byId.set(userId, { userId, role, emails: [] })
    }

    async setWorkspaceRole(userId: string, role: WorkspaceRole): Promise<void> {
        const member = (await this.members()).byId.get(userId)
        if (!member)
            throw new NotionError(400, `User ${userId} is not in the workspace`, 'ValidationError')
        if (member.role === role) return

        await this.call('updateSpaceMembership', {
            spaceId: this.spaceId,
            userId,
            membershipType: role,
        })
        member.role = role
    }

    /** Removes a user from the workspace, which also takes them off its teamspaces. */
    async removeFromWorkspace(userId: string): Promise<void> {
        const members = await this.members()
        const member = members.byId.get(userId)
        if (!member) return

        await this.call('removeUsersFromSpace', {
            userIds: [userId],
            spaceId: this.spaceId,
            revokeUserTokens: false,
        })
        members.byId.delete(userId)
        for (const email of member.emails) members.byEmail.delete(lc(email))
        for (const load of this.teamMembersLoad.values()) (await load).delete(userId)
    }

    // Teamspaces

    private teamspaceMap(): Promise<Map<string, Teamspace>> {
        this.teamsLoad ??= this.loadTeamspaces().catch((error) => {
            this.teamsLoad = undefined
            throw error
        })
        return this.teamsLoad
    }

    private async loadTeamspaces(): Promise<Map<string, Teamspace>> {
        // Joined/Unjoined are relative to the portal account, so ask for every type.
        const { teams = [] } = await this.call<TeamsV2>('getTeamsV2', {
            spaceId: this.spaceId,
            teamTypes: ['Joined', 'UnjoinedActive', 'Archived'],
        })
        return new Map(
            teams.map((team) => [
                team.id,
                {
                    id: team.id,
                    name: team.title,
                    archived: team.type === 'Archived',
                    accessLevel: team.accessLevel,
                    isDefault: team.isDefaultTeam,
                },
            ]),
        )
    }

    async teamspaces(): Promise<Teamspace[]> {
        return [...(await this.teamspaceMap()).values()]
    }

    async teamspace(teamId: string): Promise<Teamspace | undefined> {
        return (await this.teamspaceMap()).get(teamId)
    }

    /** Teamspaces with this name, archived ones included. Names aren't unique. */
    async teamspacesNamed(name: string): Promise<Teamspace[]> {
        return (await this.teamspaces()).filter((team) => lc(team.name) === lc(name))
    }

    /**
     * Creates a teamspace owned by the portal account. Not idempotent: Notion makes a second
     * teamspace with the same name, so look for one with teamspacesNamed first.
     */
    async createTeamspace(
        name: string,
        accessLevel: AccessLevel = 'closed',
        description = '',
    ): Promise<Teamspace> {
        const teams = await this.teamspaceMap()
        const { teamId } = await this.call<{ teamId: string }>('createTeam', {
            spaceId: this.spaceId,
            name,
            description,
            isDefault: false,
            accessLevel,
        })
        const team: Teamspace = { id: teamId, name, archived: false, accessLevel, isDefault: false }
        teams.set(teamId, team)
        this.teamMembersLoad.set(
            teamId,
            Promise.resolve(new Map([[this.env.NOTION_USER_ID, 'owner' as const]])),
        )
        return team
    }

    async renameTeamspace(teamId: string, name: string): Promise<void> {
        const team = await this.requireTeamspace(teamId)
        if (team.name === name) return

        await this.saveTransaction('TeamSettings.updateName', [
            { pointer: this.teamPointer(teamId), path: [], command: 'update', args: { name } },
        ])
        team.name = name
    }

    /** Teamspaces can't be permanently deleted from the API; archiving is the deletion. */
    async archiveTeamspace(teamId: string): Promise<void> {
        const team = (await this.teamspaceMap()).get(teamId)
        if (!team || team.archived) return

        await this.saveTransaction('teamsHelpers.archiveTeam', [
            {
                pointer: this.teamPointer(teamId),
                path: [],
                command: 'update',
                args: {
                    archived_by: this.env.NOTION_USER_ID,
                    archived_at: Date.now(),
                    is_default: false,
                },
            },
        ])
        team.archived = true
        team.isDefault = false
    }

    async restoreTeamspace(teamId: string): Promise<void> {
        const team = await this.requireTeamspace(teamId)
        if (!team.archived) return

        await this.saveTransaction('teamsHelpers.restoreArchivedTeam', [
            {
                pointer: this.teamPointer(teamId),
                path: [],
                command: 'update',
                args: { archived_by: null, archived_at: null, is_default: false },
            },
        ])
        team.archived = false
    }

    private async requireTeamspace(teamId: string): Promise<Teamspace> {
        const team = (await this.teamspaceMap()).get(teamId)
        if (!team)
            throw new NotionError(400, `Teamspace ${teamId} does not exist`, 'ValidationError')
        return team
    }

    // Teamspace members

    /** A teamspace's users and their roles. Groups added to it are not included. */
    teamspaceMembers(teamId: string): Promise<Map<string, TeamspaceRole>> {
        let load = this.teamMembersLoad.get(teamId)
        if (!load) {
            load = this.call<EntitiesInTeam>('getEntitiesInTeam', {
                teamId,
                spaceId: this.spaceId,
            })
                .then(
                    ({ entities = [] }) =>
                        new Map(
                            entities.flatMap((entity) =>
                                entity.entity_type === 'user' && entity.user_id
                                    ? [[entity.user_id, entity.type] as const]
                                    : [],
                            ),
                        ),
                )
                .catch((error) => {
                    this.teamMembersLoad.delete(teamId)
                    throw error
                })
            this.teamMembersLoad.set(teamId, load)
        }
        return load
    }

    /**
     * Puts a user on a teamspace with this role, adding them to the workspace too if they
     * aren't in it. Refuses archived teamspaces: Notion would quietly add them anyway.
     */
    async setTeamspaceMember(teamId: string, userId: string, role: TeamspaceRole): Promise<void> {
        const team = await this.requireTeamspace(teamId)
        if (team.archived) {
            throw new NotionError(400, `Teamspace ${team.name} is archived`, 'ValidationError')
        }
        const members = await this.teamspaceMembers(teamId)
        const current = members.get(userId)
        if (current === role) return

        if (current) {
            await this.call('updateTeamMembers', {
                spaceId: this.spaceId,
                teamId,
                existingMembersToUpdate: [{ entity_type: 'user', user_id: userId, type: role }],
            })
        } else {
            await this.call('updateTeamMembers', {
                spaceId: this.spaceId,
                teamId,
                operations: [
                    { op: 'add', member: { entity_type: 'user', type: role, user_id: userId } },
                ],
                addNewMembersToSpace: true,
            })
            // They may have just joined the workspace; reload members when next asked.
            if (!(await this.members()).byId.has(userId)) this.membersLoad = undefined
        }
        members.set(userId, role)
    }

    async removeTeamspaceMember(teamId: string, userId: string): Promise<void> {
        if (!(await this.teamspace(teamId))) return
        const members = await this.teamspaceMembers(teamId)
        if (!members.has(userId)) return

        await orDone(
            this.call('updateTeamMembers', {
                spaceId: this.spaceId,
                teamId,
                operations: [{ op: 'remove', target: { entity_type: 'user', user_id: userId } }],
            }),
        )
        members.delete(userId)
    }

    // Permission groups

    private groupMap(): Promise<Map<string, PermissionGroup>> {
        this.groupsLoad ??= this.loadGroups().catch((error) => {
            this.groupsLoad = undefined
            throw error
        })
        return this.groupsLoad
    }

    private async loadGroups(): Promise<Map<string, PermissionGroup>> {
        const groups = new Map<string, PermissionGroup>()
        let offset = 0
        for (;;) {
            const page = await this.call<GroupsPage>('getGroupsInSpace', {
                spaceId: this.spaceId,
                query: '',
                filters: {},
                limit: 100,
                ...(offset ? { cursor: { offset } } : {}),
            })
            for (const { groupId, name } of page.groups ?? [])
                groups.set(groupId, { id: groupId, name })
            if (!page.hasNextPage || !page.nextCursor || page.nextCursor.offset <= offset) break
            offset = page.nextCursor.offset
        }
        return groups
    }

    async groups(): Promise<PermissionGroup[]> {
        return [...(await this.groupMap()).values()]
    }

    async groupsNamed(name: string): Promise<PermissionGroup[]> {
        return (await this.groups()).filter((group) => lc(group.name) === lc(name))
    }

    groupMembers(groupId: string): Promise<Set<string>> {
        let load = this.groupMembersLoad.get(groupId)
        if (!load) {
            load = this.call<GroupMembers>('getSpacePermissionGroupMembers', {
                groupIds: [groupId],
                spaceId: this.spaceId,
            })
                .then(({ groupUsersMap = {} }) => new Set(groupUsersMap[groupId]?.userIds ?? []))
                .catch((error) => {
                    this.groupMembersLoad.delete(groupId)
                    throw error
                })
            this.groupMembersLoad.set(groupId, load)
        }
        return load
    }

    async createGroup(name: string, userIds: string[] = []): Promise<PermissionGroup> {
        const groups = await this.groupMap()
        const { groupId } = await this.call<{ groupId: string }>('createPermissionGroup', {
            spaceId: this.spaceId,
            name,
            userIds,
        })
        const group = { id: groupId, name }
        groups.set(groupId, group)
        this.groupMembersLoad.set(groupId, Promise.resolve(new Set(userIds)))
        return group
    }

    async deleteGroup(groupId: string): Promise<void> {
        await orDone(this.call('deletePermissionGroup', { spaceId: this.spaceId, groupId }))
        ;(await this.groupMap()).delete(groupId)
        this.groupMembersLoad.delete(groupId)
    }

    async addGroupMember(groupId: string, userId: string): Promise<void> {
        const members = await this.groupMembers(groupId)
        if (members.has(userId)) return

        await this.call('updatePermissionGroupMembers', {
            spaceId: this.spaceId,
            groupId,
            operation: { op: 'add', userIds: [userId] },
        })
        members.add(userId)
    }

    async removeGroupMember(groupId: string, userId: string): Promise<void> {
        const members = await this.groupMembers(groupId)
        if (!members.has(userId)) return

        await orDone(
            this.call('updatePermissionGroupMembers', {
                spaceId: this.spaceId,
                groupId,
                operation: { op: 'remove', userIds: [userId] },
            }),
        )
        members.delete(userId)
    }
}
