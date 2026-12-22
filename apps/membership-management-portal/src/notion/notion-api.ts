import { ServiceError } from '../service'
import Env = Cloudflare.Env

export const SERVICE = 'notion'

// Notion's public API can't manage members, so this calls the private endpoints its web app uses
// (POST app.notion.com/api/v3/<endpoint>), signed in as the service account by its token_v2
// session cookie (see NotionSession). They're undocumented and can change without notice.
const BASE = 'https://app.notion.com/api/v3'

export type TeamspaceRole = 'owner' | 'member'
/** Notion's membershipType; 'membership_admin' exists on Business and up. */
export type WorkspaceRole = 'owner' | 'membership_admin' | 'member' | 'restricted_member'
/** `role` is unknown for someone who joined during this RPC. */
export type Member = { emails: string[]; role?: WorkspaceRole }
export type AccessLevel = 'open' | 'closed'
export type Teamspace = {
    id: string
    name: string
    archived: boolean
    isDefault: boolean
    accessLevel: string
}
export type Group = { id: string; name: string; managedBy: string }
export type Entity =
    | { entity_type: 'user'; user_id: string }
    | { entity_type: 'group'; group_id: string }
type TeamspaceRecord = {
    settings: { invite_access?: string }
    permissions: { type: string; role: string; team_id?: string }[]
}
type TeamOperation = { path: string[]; command: 'update' | 'setPermissionItem'; args: object }

const lc = (value: string) => value.toLowerCase()

const READS = new Set([
    'getVisibleUsers',
    'getSpaces',
    'getTeamsV2',
    'getEntitiesInTeam',
    'syncRecordValues',
    'getAllSpacePermissionGroupsWithMemberCount',
    'getSpacePermissionGroupMembers',
])

const codeOf = (status: number, message: string) => {
    if (status === 401) return 'NOTION_SESSION_EXPIRED' // logged out, expired or mismatched session
    if (status === 403) return 'NOTION_FORBIDDEN'
    if (status === 429) return 'NOTION_RATE_LIMITED'
    if (status >= 500) return 'NOTION_UNAVAILABLE'
    if (/not found|does not exist/i.test(message)) return 'NOTION_NOT_FOUND'
    return 'NOTION_VALIDATION_FAILED'
}

/** One request, retried once on 429/5xx; failures throw ServiceError. */
export async function post(
    version: string,
    endpoint: string,
    body: object,
    headers: Record<string, string>,
    retry = true,
): Promise<Response> {
    let res: Response
    try {
        res = await fetch(`${BASE}/${endpoint}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                // The web client's version (see NotionSession); Notion 400s without it.
                'notion-client-version': version,
                'user-agent': 'lhd-membership-worker',
                ...headers,
            },
            body: JSON.stringify(body),
        })
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        throw new ServiceError(SERVICE, 'NOTION_UNAVAILABLE', true, message)
    }
    if (res.ok) return res

    const retryable = res.status === 429 || res.status >= 500
    if (retryable && retry) {
        const wait = Math.min(Number(res.headers.get('retry-after')) || 1, 10)
        await scheduler.wait(wait * 1000)
        return post(version, endpoint, body, headers, false)
    }
    const error: { debugMessage?: string; message?: string } =
        (await res.json<object | null>().catch(() => null)) ?? {}
    const message =
        error.debugMessage || error.message || `Notion returned ${res.status} for ${endpoint}`
    throw new ServiceError(SERVICE, codeOf(res.status, message), retryable, message)
}

/**
 * One workspace, per RPC: one method per thing the service needs, nothing about teams. Reads are
 * cached; writes skip no-ops and update the cache once Notion accepts them. Failures throw
 * ServiceError, except removals of things already gone, which succeed.
 */
export class NotionWorkspace {
    private readonly cache = new Map<string, Promise<any>>()
    /** Whether a write was sent (even if it failed), so this RPC may have changed Notion. */
    wrote = false

    constructor(private readonly env: Env) {}

    get actor() {
        return this.env.NOTION_SERVICE_USER_ID
    }

    private get spaceId() {
        return this.env.NOTION_WORKSPACE_ID
    }

    private once<T>(key: string, load: () => Promise<T>): Promise<T> {
        let value = this.cache.get(key)
        if (!value) {
            value = load()
            value.catch(() => this.cache.delete(key))
            this.cache.set(key, value)
        }
        return value
    }

    /**
     * A signed-in request. It waits out a login, and a request Notion rejects for its session (so
     * changed nothing) is retried once with the new one. No login in time fails retryably. Only
     * idempotent requests are retried on 429/5xx, which can come after Notion applied them.
     */
    private async call<T = unknown>(
        endpoint: string,
        body: object,
        idempotent = true,
        retry = true,
    ): Promise<T> {
        const stub = this.env.NOTION_SESSION!.getByName('session')
        const loginFailed = (e: unknown): never => {
            const message = `Couldn't log in as NOTION_SERVICE_EMAIL: ${e instanceof Error ? e.message : String(e)}`
            throw new ServiceError(SERVICE, 'NOTION_LOGIN_FAILED', false, message)
        }
        const session = await this.once('session', () => stub.session().catch(loginFailed))
        if (!session)
            throw new ServiceError(
                SERVICE,
                'NOTION_LOGGING_IN',
                true,
                `Notion needs a new login, and its email to ${this.env.NOTION_SERVICE_EMAIL} hasn't arrived yet. Retry in a few minutes.`,
            )
        try {
            const headers = {
                cookie: `token_v2=${session.token}; notion_user_id=${this.actor}`,
                // Outside a browser, requests that don't name the acting account come back 401.
                'x-notion-active-user-header': this.actor,
                'x-notion-space-id': this.spaceId,
            }
            if (!READS.has(endpoint)) this.wrote = true
            const res = await post(session.version, endpoint, body, headers, idempotent)
            // Unchecked on purpose: each endpoint wrapper declares the response shape it reads.
            return await res.json<T>()
        } catch (e) {
            if (!(retry && e instanceof ServiceError && e.code === 'NOTION_SESSION_EXPIRED'))
                throw e
            this.cache.delete('session')
            await this.once('session', () => stub.rejected(session.token).catch(loginFailed))
            return this.call<T>(endpoint, body, idempotent, false)
        }
    }

    // Workspace members

    /** Each workspace member's emails (lowercase) and role, by Notion user ID. */
    members(): Promise<Map<string, Member>> {
        return this.once('members', async () => {
            const { users = [] } = await this.call<{
                users?: { userId: string; aliases?: string[]; membershipType: WorkspaceRole }[]
            }>('getVisibleUsers', { spaceId: this.spaceId })
            // A workspace the account isn't in comes back as an empty list, not an error.
            if (!users.some((user) => user.userId === this.actor))
                throw new ServiceError(
                    SERVICE,
                    'NOTION_FORBIDDEN',
                    false,
                    `The service account isn't in workspace ${this.spaceId}; check NOTION_WORKSPACE_ID and NOTION_SERVICE_USER_ID`,
                )
            return new Map(
                users.map(({ userId, aliases = [], membershipType }) => [
                    userId,
                    { emails: aliases.map(lc), role: membershipType },
                ]),
            )
        })
    }

    /** The workspace member with this email, if any. */
    async memberId(email: string): Promise<string | undefined> {
        const members = [...(await this.members())]
        return members.find(([, { emails }]) => emails.includes(lc(email)))?.[0]
    }

    /**
     * The role for full members who aren't owners: 'member' needs a paid plan, so a Free
     * workspace uses 'restricted_member'. An unknown plan fails rather than guess.
     */
    nonOwnerRole(): Promise<WorkspaceRole> {
        return this.once('nonOwnerRole', async () => {
            type Space = { subscription_tier?: string; plan_type?: string }
            // Keyed by user ID; records may or may not be wrapped in a second `value`.
            const accounts = await this.call<
                Record<string, { space?: Record<string, { value?: Space & { value?: Space } }> }>
            >('getSpaces', {})
            const record = Object.values(accounts)
                .map((account) => account.space?.[this.spaceId]?.value)
                .find(Boolean)
            const space = record?.value ?? record
            const tier = lc(space?.subscription_tier ?? space?.plan_type ?? '')
            if (/^(plus|business|enterprise)/.test(tier)) return 'member'
            if (tier.includes('free')) return 'restricted_member'
            throw new ServiceError(
                SERVICE,
                'NOTION_UNKNOWN_PLAN',
                false,
                `Can't tell which roles workspace ${this.spaceId} offers from its plan ("${tier}")`,
            )
        })
    }

    async setWorkspaceRole(userId: string, role: WorkspaceRole): Promise<void> {
        const member = (await this.members()).get(userId)
        if (!member || member.role === role) return
        await this.call('updateSpaceMembership', {
            spaceId: this.spaceId,
            userId,
            membershipType: role,
        })
        member.role = role
    }

    async addToWorkspace(userId: string, email: string, role: WorkspaceRole): Promise<void> {
        const members = await this.members()
        if (members.has(userId)) return
        await this.call('addMembersToSpace', {
            spaceId: this.spaceId,
            userIds: [userId],
            membershipType: role,
        })
        members.set(userId, { emails: [lc(email)], role })
    }

    groups(): Promise<Group[]> {
        return this.once('groups', async () => {
            const { groupsWithMemberCount } = await this.call<{
                groupsWithMemberCount: {
                    group: { group_id: string; name: string }
                    managedBy: string
                }[]
            }>('getAllSpacePermissionGroupsWithMemberCount', { spaceId: this.spaceId })
            return groupsWithMemberCount.map(({ group, managedBy }) => ({
                id: group.group_id,
                name: group.name,
                managedBy,
            }))
        })
    }

    async createGroup(name: string): Promise<string> {
        const groups = await this.groups()
        const { groupId } = await this.call<{ groupId: string }>(
            'createPermissionGroup',
            { spaceId: this.spaceId, name },
            false,
        )
        groups.push({ id: groupId, name, managedBy: 'admin_managed' })
        return groupId
    }

    groupMembers(groupId: string): Promise<Map<string, TeamspaceRole>> {
        return this.once(`group:${groupId}`, async () => {
            const { groupUsersMap } = await this.call<{
                groupUsersMap: Record<string, { userIds: string[] }>
            }>('getSpacePermissionGroupMembers', { spaceId: this.spaceId, groupIds: [groupId] })
            const userIds = groupUsersMap[groupId]?.userIds ?? []
            const table = 'space_permission_group_member'
            const members = new Map<string, TeamspaceRole>()
            for (let offset = 0; offset < userIds.length; offset += 50) {
                const ids = userIds.slice(offset, offset + 50)
                const records = await this.records<{ membership_type?: unknown }>(
                    table,
                    ids.map((id) => `${id}|${groupId}|${this.spaceId}`),
                )
                for (const [index, { membership_type: type }] of records.entries()) {
                    // Notion also omits membership_type for ordinary group members.
                    const role =
                        type === undefined || type === 'restricted_member' ? 'member' : type
                    if (role !== 'owner' && role !== 'member')
                        throw new Error(
                            `Notion returned an unknown group membership role for group ${groupId}: ${typeof type === 'string' ? JSON.stringify(type) : type === null ? 'null' : typeof type}`,
                        )
                    members.set(ids[index], role)
                }
            }
            return members
        })
    }

    async setGroupMember(groupId: string, userId: string, role?: TeamspaceRole): Promise<void> {
        const members = await this.groupMembers(groupId)
        const current = members.get(userId)
        if (current === role) return
        const update = (operation: object) =>
            this.call('updatePermissionGroupMembers', { spaceId: this.spaceId, groupId, operation })
        if (!role) {
            await update({ op: 'remove', userIds: [userId] }).catch(ignoreMissing)
            members.delete(userId)
            return
        }
        if (!current) {
            await update({ op: 'add', userIds: [userId] })
            members.set(userId, 'member')
        }
        if (members.get(userId) !== role) {
            await update({ op: 'setRole', updates: [{ userId, membershipType: role }] })
            members.set(userId, role)
        }
    }

    private async records<T>(table: string, ids: string[]): Promise<T[]> {
        const { recordMap } = await this.call<{
            recordMap: Record<string, Record<string, { value?: { value?: T } }>>
        }>('syncRecordValues', {
            requests: ids.map((id) => ({
                pointer: { table, id, spaceId: this.spaceId },
                version: -1,
            })),
        })
        return ids.map((id) => {
            const value = recordMap[table]?.[id]?.value?.value
            if (!value) throw new Error(`Notion did not return a readable ${table} record`)
            return value
        })
    }

    /** The user ID for an email, creating a placeholder account (Notion emails them) if it has none. */
    async userIdFor(email: string): Promise<string> {
        return (
            (await this.memberId(email)) ??
            this.once(`user:${lc(email)}`, async () => {
                const { userId } = await this.call<{ userId: string }>('createEmailUser', {
                    email,
                    preferredLocaleOrigin: 'inferred_from_inviter',
                    preferredLocale: 'en-US',
                })
                const member = (await this.members()).get(userId)
                if (member && !member.emails.includes(lc(email))) member.emails.push(lc(email))
                return userId
            })
        )
    }

    /** Also takes them off every teamspace. */
    async removeFromWorkspace(userId: string): Promise<void> {
        const members = await this.members()
        if (!members.has(userId)) return
        await this.call('removeUsersFromSpace', {
            userIds: [userId],
            spaceId: this.spaceId,
            revokeUserTokens: false,
        }).catch(ignoreMissing)
        members.delete(userId)
        for (const [key, value] of this.cache) {
            if (key.startsWith('teamspace:') || key.startsWith('group:'))
                (await value).delete(userId)
        }
    }

    // Teamspaces

    teamspaces(): Promise<Map<string, Teamspace>> {
        return this.once('teamspaces', async () => {
            // Joined/UnjoinedActive are relative to the service account, so ask for every type.
            const { teams } = await this.call<{
                teams: {
                    id: string
                    type: string
                    title: string
                    isDefaultTeam: boolean
                    accessLevel: string
                }[]
            }>('getTeamsV2', {
                spaceId: this.spaceId,
                teamTypes: ['Joined', 'UnjoinedActive', 'Archived'],
            })
            return new Map(
                teams.map(({ id, type, title, isDefaultTeam, accessLevel }) => [
                    id,
                    {
                        id,
                        name: title,
                        archived: type === 'Archived',
                        isDefault: isDefaultTeam,
                        accessLevel,
                    },
                ]),
            )
        })
    }

    /**
     * Teamspaces with this name, archived ones included: names aren't unique. Never the default
     * teamspace, which everyone joins and no team owns.
     */
    async teamspacesNamed(name: string): Promise<Teamspace[]> {
        return [...(await this.teamspaces()).values()].filter(
            (t) => !t.isDefault && lc(t.name) === lc(name),
        )
    }

    /** Not idempotent: Notion makes another teamspace with the same name. */
    async createTeamspace(name: string, accessLevel: AccessLevel): Promise<string> {
        const teamspaces = await this.teamspaces()
        const { teamId: id } = await this.call<{ teamId: string }>(
            'createTeam',
            {
                spaceId: this.spaceId,
                name,
                description: '',
                isDefault: false,
                accessLevel,
            },
            false,
        )
        teamspaces.set(id, { id, name, archived: false, isDefault: false, accessLevel })
        this.cache.set(`teamspace:${id}`, Promise.resolve(new Map([[this.actor, 'owner']])))
        return id
    }

    teamspaceSettings(id: string): Promise<TeamspaceRecord> {
        return this.once(`settings:${id}`, async () => {
            const [record] = await this.records<TeamspaceRecord>('team', [id])
            if (!record.settings || !Array.isArray(record.permissions))
                throw new Error('Notion did not return teamspace settings and permissions')
            return record
        })
    }

    async setAccessLevel(team: Teamspace, accessLevel: AccessLevel): Promise<void> {
        if (team.accessLevel === accessLevel) return
        const { settings, permissions } = await this.teamspaceSettings(team.id)
        const everyone = permissions.find((p) => p.type === 'space_permission')
        const member = permissions.find((p) => p.type === 'explicit_team_permission')
        const role =
            accessLevel === 'closed'
                ? 'none'
                : everyone && everyone.role !== 'none'
                  ? everyone.role
                  : (member?.role ?? 'editor')
        await this.updateTeam(team.id, 'teamActions.setTeamAccessLevel', [
            {
                path: ['settings'],
                command: 'update',
                args: {
                    visibility: 'space_members',
                    space_member_join_access: accessLevel === 'open' ? 'self_join' : 'invite_only',
                    invite_access: accessLevel === 'open' ? 'team_members' : settings.invite_access,
                },
            },
            {
                path: ['permissions'],
                command: 'setPermissionItem',
                args: { type: 'space_permission', role },
            },
        ])
        team.accessLevel = accessLevel
        this.cache.delete(`settings:${team.id}`)
    }

    /** Archiving is the only deletion Notion offers. */
    async setArchived(teamId: string, archived: boolean): Promise<void> {
        const teamspace = (await this.teamspaces()).get(teamId)
        if (!teamspace || teamspace.archived === archived) return
        await this.updateTeam(
            teamId,
            archived ? 'teamsHelpers.archiveTeam' : 'teamsHelpers.restoreArchivedTeam',
            [
                {
                    path: [],
                    command: 'update',
                    args: {
                        archived_by: archived ? this.actor : null,
                        archived_at: archived ? Date.now() : null,
                        is_default: false,
                    },
                },
            ],
        )
        Object.assign(teamspace, { archived, isDefault: false })
    }

    private async updateTeam(
        teamId: string,
        userAction: string,
        operations: TeamOperation[],
    ): Promise<void> {
        await this.call('saveTransactionsFanout', {
            requestId: crypto.randomUUID(),
            transactions: [
                {
                    id: crypto.randomUUID(),
                    spaceId: this.spaceId,
                    debug: { userAction },
                    operations: operations.map((operation) => ({
                        pointer: { table: 'team', id: teamId, spaceId: this.spaceId },
                        ...operation,
                    })),
                },
            ],
        })
    }

    // Teamspace members

    /** Explicit teamspace permissions, including groups. Group keys are prefixed with `group:`. */
    teamspaceMembers(teamId: string): Promise<Map<string, TeamspaceRole>> {
        return this.once(`teamspace:${teamId}`, async () => {
            const { entities } = await this.call<{
                entities: (Entity & { type: TeamspaceRole })[]
            }>('getEntitiesInTeam', { teamId, spaceId: this.spaceId })
            return new Map(entities.map((entity) => [entityKey(entity), entity.type]))
        })
    }

    async setTeamspaceMember(teamId: string, entity: Entity, role: TeamspaceRole): Promise<void> {
        // Notion would quietly add them to an archived teamspace.
        if ((await this.teamspaces()).get(teamId)?.archived !== false)
            throw new ServiceError(
                SERVICE,
                'NOTION_NOT_FOUND',
                false,
                `Teamspace ${teamId} doesn't exist or is archived`,
            )
        const members = await this.teamspaceMembers(teamId)
        const key = entityKey(entity)
        const current = members.get(key)
        if (current === role) return

        const member = { ...entity, type: role }
        await this.call(
            'updateTeamMembers',
            current
                ? { spaceId: this.spaceId, teamId, existingMembersToUpdate: [member] }
                : {
                      spaceId: this.spaceId,
                      teamId,
                      operations: [{ op: 'add', member }],
                  },
        )
        members.set(key, role)
    }

    async removeTeamspaceMember(teamId: string, entity: Entity): Promise<void> {
        if (!(await this.teamspaces()).has(teamId)) return
        const members = await this.teamspaceMembers(teamId)
        const key = entityKey(entity)
        if (!members.has(key)) return
        await this.call('updateTeamMembers', {
            spaceId: this.spaceId,
            teamId,
            operations: [{ op: 'remove', target: entity }],
        }).catch(ignoreMissing)
        members.delete(key)
    }
}

const entityKey = (entity: Entity) =>
    entity.entity_type === 'user' ? entity.user_id : `group:${entity.group_id}`

const ignoreMissing = (error: unknown) => {
    if (!(error instanceof ServiceError && error.code === 'NOTION_NOT_FOUND')) throw error
}
