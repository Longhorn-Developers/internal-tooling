import type { MembershipState, Team, User } from '../db/access'
import type { Vertical } from '../db/schema'
import { Service, ServiceError } from '../service'
import type { FixServiceResult, NeededChange, ServiceResult } from '../service'
import { NotionWorkspace, SERVICE } from './notion-api'
import type { AccessLevel, Entity, Teamspace, TeamspaceRole, WorkspaceRole } from './notion-api'

const manual = new Set([
    'account_setup',
    'duplicate_group',
    'group_access',
    'group_owner_role',
    'duplicate_teamspace',
    'teamspace_conflict',
    'unowned_teamspace',
])
const setupCodes = new Set([
    'NOTION_LOGGING_IN',
    'NOTION_LOGIN_FAILED',
    'NOTION_SESSION_EXPIRED',
    'NOTION_FORBIDDEN',
    'NOTION_UNKNOWN_PLAN',
])
const prerequisites = new Set(['create_group', 'create_teamspace', 'restore_teamspace'])
const lc = (value: string) => value.toLowerCase()
const matches = (a: NeededChange, b: NeededChange) =>
    a.service === b.service &&
    a.kind === b.kind &&
    a.target === b.target &&
    a.teamId === b.teamId &&
    a.userId === b.userId

type Roster = Map<string, TeamspaceRole>
type GroupSpec = { name: string; teamId?: string; roster: Roster }
type SpaceSpec = { name: string; teamId?: string; group?: GroupSpec; access: AccessLevel }
type Model = { users: User[]; groups: GroupSpec[]; spaces: SpaceSpec[] }
type Work = {
    change: NeededChange
    apply?: () => Promise<void>
    groupId?: string
    memberId?: string
}

/** D1 defines group memberships and direct teamspace ownership. Sync and actions use the same plan. */
export class NotionService extends Service {
    readonly name = SERVICE
    private readonly ws = new NotionWorkspace(this.env)
    private stateLoad?: Promise<MembershipState>

    async addUserToTeam(user: User, team: Team, vertical: Vertical): Promise<ServiceResult> {
        return this.reconcile(
            user,
            (group) =>
                group.teamId === team.id || (vertical === 'design' && group.name === this.design),
        )
    }

    async removeUserFromTeam(user: User, team: Team): Promise<ServiceResult> {
        // Removing a team assignment can also change the user's combined design role.
        return this.reconcile(
            user,
            (group) => group.teamId === team.id || group.name === this.design,
        )
    }

    async onboardUser(user: User): Promise<ServiceResult> {
        const model = await this.model()
        if (!model.groups.some(({ roster }) => roster.has(user.id))) return this.done()
        return this.reconcile(user)
    }

    async deactivateUser(user: User): Promise<ServiceResult> {
        return this.reconcile(user)
    }

    async updateUser(before: User, after: User): Promise<ServiceResult> {
        if (lc(before.email) === lc(after.email)) return this.done()
        return this.reconcile(after, undefined, before.email)
    }

    async makeExec(user: User): Promise<ServiceResult> {
        return this.reconcile(user, (group) => group.name === this.exec, undefined, true)
    }

    async removeExec(user: User): Promise<ServiceResult> {
        return this.makeExec(user)
    }

    async createTeam(team: Team): Promise<ServiceResult> {
        const model = await this.model()
        if ((await this.ws.members()).get(this.ws.actor)?.role !== 'owner')
            throw new ServiceError(
                SERVICE,
                'NOTION_FORBIDDEN',
                false,
                'Make the Notion service account a workspace owner before creating teams',
            )
        const [teamspaces, groups] = await Promise.all([
            this.ws.teamspacesNamed(team.name),
            this.ws.groups(),
        ])
        if (teamspaces.length || groups.some(({ name }) => lc(name) === lc(team.name))) {
            const change = this.work(
                'teamspace_conflict',
                team.name,
                `A Notion group or teamspace named ${team.name} already exists; rename it or the team`,
                team.id,
            ).change
            return { changes: [change], failed: true }
        }
        const executive = model.groups[0]
        const blocked = (await this.planGroup(executive, model.users, true)).filter(
            ({ change }) => change.blocking || change.kind === 'remove_group_member',
        )
        if (blocked.length)
            return {
                changes: blocked.map(({ change }) => ({ ...change, blocking: true })),
                failed: true,
            }
        const execGroup = groups.find(({ name }) => lc(name) === lc(executive.name))!
        await this.ws.createGroup(team.name)
        await this.ws.createTeamspace(team.name, 'open')
        const [space] = await this.ws.teamspacesNamed(team.name)
        const group = groups.find(({ name }) => lc(name) === lc(team.name))!
        await this.ws.setTeamspaceMember(
            space.id,
            { entity_type: 'group', group_id: execGroup.id },
            'owner',
        )
        await this.ws.setTeamspaceMember(
            space.id,
            { entity_type: 'group', group_id: group.id },
            'member',
        )
        return this.done()
    }

    async deleteTeam(team: Team): Promise<ServiceResult> {
        const model = await this.model()
        if (
            model.groups.some(({ name }) => lc(name) === lc(team.name)) ||
            model.spaces.some(({ name }) => lc(name) === lc(team.name))
        )
            return this.done()
        const group = { name: team.name, teamId: team.id, roster: new Map() }
        const members = await this.ws.members()
        const groupPlan = await this.planGroup(group, model.users, false)
        const teamspaces = (await this.ws.teamspacesNamed(team.name)).filter(
            (space) => !space.archived,
        )
        const leaving = new Set(groupPlan.flatMap(({ memberId }) => (memberId ? [memberId] : [])))
        const work = [...groupPlan]
        for (const space of teamspaces) {
            const entities = await this.ws.teamspaceMembers(space.id)
            const blocked = this.teamspaceAccess(space, entities, team.id)
            if (blocked) work.push(blocked)
            else
                work.push(
                    this.work(
                        'archive_teamspace',
                        space.id,
                        `Archive ${space.name}`,
                        team.id,
                        undefined,
                        () => this.ws.setArchived(space.id, true),
                    ),
                )
            for (const id of entities.keys()) if (!id.startsWith('group:')) leaving.add(id)
        }
        for (const id of leaving) {
            const user = model.users.find((user) =>
                members.get(id)?.emails.includes(lc(user.email)),
            )
            if (
                user &&
                id !== this.ws.actor &&
                !model.groups.some(({ roster }) => roster.has(user.id))
            )
                work.push(this.workspaceRemoval(id, user))
            // Losing a team can also change membership or ownership in Design Team.
            else if (user && id !== this.ws.actor)
                work.push(
                    ...(await this.personPlan(model, user, (spec) => spec.name === this.design)),
                )
        }
        return this.applyAction(work, model)
    }

    async syncService(): Promise<ServiceResult> {
        return this.done((await this.audit()).map(({ change }) => change))
    }

    async syncTeam(team: Team): Promise<ServiceResult> {
        const model = await this.model()
        const space = model.spaces.find((space) => space.teamId === team.id)
        if (!space?.group) return this.done()
        const [groupWork, spaceWork, execWork] = await Promise.all([
            this.planGroup(space.group, model.users, true),
            this.planSpace(space, model, true),
            this.planGroup(model.groups[0], model.users, true),
        ])
        return this.done(
            [
                ...groupWork,
                ...spaceWork,
                ...execWork.filter(
                    ({ change }) => change.blocking || change.kind === 'remove_group_member',
                ),
            ].map(({ change }) => change),
        )
    }

    async syncUser(user: User): Promise<ServiceResult> {
        const model = await this.model()
        const groups = model.groups.filter(({ roster }) => roster.has(user.id))
        const names = new Set([
            ...groups.map(({ name }) => name),
            ...model.spaces
                .filter(({ group }) =>
                    group ? groups.includes(group) : groups.some((g) => g.name === this.exec),
                )
                .map(({ name }) => name),
        ])
        if (groups.length) names.add(this.exec)
        return this.done(
            (await this.audit(model))
                .map(({ change }) => change)
                .filter(
                    (change) =>
                        change.userId === user.id || (change.blocking && names.has(change.target)),
                ),
        )
    }

    override setupChange(error: unknown): NeededChange | undefined {
        if (!(error instanceof ServiceError && setupCodes.has(error.code)) || this.ws.wrote)
            return undefined
        return this.work('account_setup', error.code, error.message).change
    }

    override orderFixes(changes: NeededChange[]): NeededChange[] {
        return [...changes].sort((a, b) => this.phase(a) - this.phase(b))
    }

    async autoFix(changes: NeededChange[]): Promise<FixServiceResult> {
        const result: FixServiceResult = {
            changes: [],
            failed: false,
            rejected: [],
            failedChanges: [],
        }
        if (!changes.some((change) => change.service === this.name && !manual.has(change.kind))) {
            result.rejected = changes
            return result
        }
        const current = await this.audit()
        const selected = new Map<NeededChange, Work>()
        for (const change of this.orderFixes(changes)) {
            if (change.service !== this.name || manual.has(change.kind)) {
                result.rejected.push(change)
                continue
            }
            const work = current.find((item) => item.apply && matches(item.change, change))
            if (work && ![...selected.values()].includes(work)) selected.set(change, work)
            else
                result.failedChanges.push({
                    change,
                    error: new Error(
                        `${change.kind}: ${change.target} is no longer a required correction`,
                    ),
                })
        }
        const selectedGroups = new Set(
            [...selected.values()]
                .filter(({ change }) => change.kind === 'set_teamspace_group')
                .map(({ groupId }) => groupId),
        )
        // Attaching a group with stray members would give them access to the space.
        const blocked = current.filter((item) => {
            const { change, apply, groupId } = item
            if (
                selectedGroups.has(groupId) &&
                groupId &&
                (change.kind === 'group_access' ||
                    (change.kind === 'remove_group_member' &&
                        ![...selected.values()].includes(item)))
            )
                return true
            return (
                !apply &&
                change.blocking &&
                changes.some(
                    (selection) =>
                        matches(selection, change) ||
                        (selection.userId !== undefined &&
                            selection.userId === change.userId &&
                            (selection.kind === 'set_member' ||
                                selection.kind === 'set_group_owner')),
                )
            )
        })
        if (blocked.length) {
            result.changes = blocked.map(({ change }) => ({ ...change, blocking: true }))
            result.rejected.push(...selected.keys())
            result.failed = true
            return result
        }
        const failedCleanups = new Set<string>()
        for (const [change, { apply, groupId }] of selected) {
            if (change.kind === 'set_teamspace_group' && groupId && failedCleanups.has(groupId)) {
                result.rejected.push(change)
                continue
            }
            await apply!().catch((error: unknown) => {
                if (change.kind === 'remove_group_member' && groupId) failedCleanups.add(groupId)
                result.failedChanges.push({
                    change,
                    error: error instanceof Error ? error : new Error(String(error)),
                })
            })
        }
        result.failed = result.failedChanges.length > 0
        return result
    }

    private async audit(model?: Model): Promise<Work[]> {
        model ??= await this.model()
        const work: Work[] = []
        for (const group of model.groups)
            work.push(...(await this.planGroup(group, model.users, true)))
        for (const space of model.spaces) work.push(...(await this.planSpace(space, model, true)))

        for (const [id, { emails, role }] of await this.ws.members()) {
            if (id === this.ws.actor) continue
            const user = model.users.find(({ email }) => emails.includes(lc(email)))
            if (!user || !model.groups.some(({ roster }) => roster.has(user.id))) {
                work.push(this.workspaceRemoval(id, user))
                continue
            }
            const wanted = await this.roleOf(user)
            if (role !== wanted) work.push(this.workspaceRoleChange(id, user, wanted))
        }
        const names = new Set(model.spaces.map(({ name }) => lc(name)))
        for (const space of (await this.ws.teamspaces()).values()) {
            if (space.archived || space.isDefault || names.has(lc(space.name))) continue
            const members = await this.ws.teamspaceMembers(space.id)
            work.push(
                this.teamspaceAccess(space, members) ??
                    this.work(
                        'archive_teamspace',
                        space.id,
                        `${space.name} has no team in the database`,
                        undefined,
                        undefined,
                        () => this.ws.setArchived(space.id, true),
                    ),
            )
        }
        return work
    }

    private async planGroup(
        spec: GroupSpec,
        users: User[],
        required: boolean,
        focus?: User,
    ): Promise<Work[]> {
        const groups = (await this.ws.groups()).filter(({ name }) => lc(name) === lc(spec.name))
        const [group] = groups
        if (groups.length > 1)
            return [
                this.work(
                    'duplicate_group',
                    spec.name,
                    `Several Notion groups are named ${spec.name}; rename the extras`,
                    spec.teamId,
                ),
            ]
        if (!group)
            return required
                ? [
                      this.work(
                          'create_group',
                          spec.name,
                          `${spec.name} has no Notion group`,
                          spec.teamId,
                          undefined,
                          () => this.ws.createGroup(spec.name),
                      ),
                  ]
                : []

        const members = await this.ws.members()
        const current = await this.ws.groupMembers(group.id)
        const work: Work[] = []
        for (const user of focus ? [focus] : users) {
            const role = spec.roster.get(user.id)
            if (!role) continue
            const id = await this.ws.memberId(user.email)
            if (id && current.get(id) === role) continue
            const needsPromotion =
                role === 'owner' &&
                id !== undefined &&
                members.get(id)?.role === 'restricted_member'
            const workspaceRole = !id || needsPromotion ? await this.roleOf(user) : undefined
            if (role === 'owner' && workspaceRole === 'restricted_member') {
                work.push(
                    this.work(
                        'group_owner_role',
                        `${spec.name}: ${user.email}`,
                        `${user.email} needs a full workspace role to own the ${spec.name} group; the current plan only allows restricted members`,
                        spec.teamId,
                        user.id,
                    ),
                )
                continue
            }
            work.push(
                this.work(
                    role === 'owner' ? 'set_group_owner' : 'set_group_member',
                    `${spec.name}: ${user.email}`,
                    `${user.email} should be a group ${role} of ${spec.name}`,
                    spec.teamId,
                    user.id,
                    async () => {
                        const userId = id ?? (await this.ws.userIdFor(user.email))
                        if (workspaceRole) {
                            await this.ws.addToWorkspace(userId, user.email, workspaceRole)
                            if (needsPromotion)
                                await this.ws.setWorkspaceRole(userId, workspaceRole)
                        }
                        await this.ws.setGroupMember(group.id, userId, role)
                    },
                ),
            )
        }
        for (const id of current.keys()) {
            if (id === this.ws.actor) continue
            const user = users.find(({ email }) => members.get(id)?.emails.includes(lc(email)))
            if ((focus && focus.id !== user?.id) || (user && spec.roster.has(user.id))) continue
            work.push({
                ...this.work(
                    'remove_group_member',
                    `${spec.name}: ${id}`,
                    `${user?.email ?? members.get(id)?.emails[0] ?? id} should not be in the ${spec.name} group`,
                    spec.teamId,
                    user?.id,
                    () => this.ws.setGroupMember(group.id, id),
                ),
                groupId: group.id,
                memberId: id,
            })
        }
        const mayManage =
            members.get(this.ws.actor)?.role === 'owner' || current.get(this.ws.actor) === 'owner'
        if (work.length && (group.managedBy === 'scim_managed' || !mayManage))
            return [
                {
                    ...this.work(
                        'group_access',
                        spec.name,
                        `Allow the Notion service account to manage the ${spec.name} group in Notion`,
                        spec.teamId,
                    ),
                    groupId: group.id,
                },
            ]
        return work
    }

    private async planSpace(
        spec: SpaceSpec,
        model: Model,
        required: boolean,
        focus?: User,
    ): Promise<Work[]> {
        const named = await this.ws.teamspacesNamed(spec.name)
        const active = named.filter(({ archived }) => !archived)
        if (active.length > 1 || (!active.length && named.length > 1))
            return [
                this.work(
                    'duplicate_teamspace',
                    spec.name,
                    `Several Notion teamspaces are named ${spec.name}; rename or archive the extras`,
                    spec.teamId,
                ),
            ]
        const [space] = active
        if (!space) {
            if (!required) return []
            return named.length
                ? [
                      this.work(
                          'restore_teamspace',
                          spec.name,
                          `${spec.name}'s Notion teamspace is archived`,
                          spec.teamId,
                          undefined,
                          () => this.ws.setArchived(named[0].id, false),
                      ),
                  ]
                : [
                      this.work(
                          'create_teamspace',
                          spec.name,
                          `${spec.name} has no Notion teamspace`,
                          spec.teamId,
                          undefined,
                          () => this.ws.createTeamspace(spec.name, spec.access),
                      ),
                  ]
        }

        const current = await this.ws.teamspaceMembers(space.id)
        const members = await this.ws.members()
        const work: Work[] = []
        const groups = await this.ws.groups()
        const desiredGroups = new Map<string, TeamspaceRole>()
        let groupsResolved = true
        for (const [name, role] of [
            [this.exec, 'owner'],
            [spec.group?.name, 'member'],
        ] as const) {
            if (!name) continue
            const found = groups.filter((group) => lc(group.name) === lc(name))
            if (found.length !== 1) {
                groupsResolved = false
                continue
            }
            const [{ id }] = found
            desiredGroups.set(`group:${id}`, role)
            if (current.get(`group:${id}`) !== role && required)
                work.push({
                    ...this.work(
                        'set_teamspace_group',
                        `${space.name}: ${name}`,
                        `${name} should be a teamspace ${role} of ${space.name}`,
                        spec.teamId,
                        undefined,
                        () =>
                            this.ws.setTeamspaceMember(
                                space.id,
                                { entity_type: 'group', group_id: id },
                                role,
                            ),
                    ),
                    groupId: id,
                })
        }
        if (required && space.accessLevel !== spec.access) {
            work.push(
                this.work(
                    'set_teamspace_access',
                    space.name,
                    `${space.name} should be ${spec.access}`,
                    spec.teamId,
                    undefined,
                    () => this.ws.setAccessLevel(space, spec.access),
                ),
            )
        }
        for (const user of focus ? [focus] : model.users) {
            if (spec.group?.roster.get(user.id) !== 'owner') continue
            const id = await this.ws.memberId(user.email)
            if (id && current.get(id) === 'owner') continue
            const workspaceRole = id ? undefined : await this.roleOf(user)
            work.push(
                this.work(
                    'set_member',
                    `${space.name}: ${user.email}`,
                    `${user.email} should be a direct teamspace owner of ${space.name}`,
                    spec.teamId,
                    user.id,
                    async () => {
                        const userId = id ?? (await this.ws.userIdFor(user.email))
                        if (workspaceRole)
                            await this.ws.addToWorkspace(userId, user.email, workspaceRole)
                        await this.ws.setTeamspaceMember(
                            space.id,
                            { entity_type: 'user', user_id: userId },
                            'owner',
                        )
                    },
                ),
            )
        }
        for (const key of current.keys()) {
            if (key === this.ws.actor || desiredGroups.has(key)) continue
            const group = key.startsWith('group:')
            if (group && (focus || !groupsResolved)) continue
            const user = group
                ? undefined
                : model.users.find(({ email }) => members.get(key)?.emails.includes(lc(email)))
            if (
                (focus && focus.id !== user?.id) ||
                (user && spec.group?.roster.get(user.id) === 'owner')
            )
                continue
            const entity: Entity = group
                ? { entity_type: 'group', group_id: key.slice(6) }
                : { entity_type: 'user', user_id: key }
            const name = group
                ? groups.find(({ id }) => id === key.slice(6))?.name
                : (user?.email ?? members.get(key)?.emails[0])
            work.push(
                this.work(
                    group ? 'remove_teamspace_group' : 'remove_member',
                    `${space.name}: ${key}`,
                    `${name ?? key} has stray permissions on ${space.name}`,
                    spec.teamId,
                    user?.id,
                    () => this.ws.removeTeamspaceMember(space.id, entity),
                ),
            )
        }
        const blocked = work.length && this.teamspaceAccess(space, current, spec.teamId)
        if (blocked) return [blocked]
        if (work.some(({ change }) => change.kind === 'set_teamspace_access'))
            await this.ws.teamspaceSettings(space.id)
        return work
    }

    private teamspaceAccess(
        space: Teamspace,
        members: Map<string, TeamspaceRole>,
        teamId?: string,
    ) {
        if (members.get(this.ws.actor) === 'owner') return undefined
        return this.work(
            'unowned_teamspace',
            space.name,
            `Make ${this.env.NOTION_SERVICE_EMAIL} an owner of ${space.name} so the portal can manage it`,
            teamId,
        )
    }

    private async personPlan(
        model: Model,
        user: User,
        include: (group: GroupSpec) => boolean,
    ): Promise<Work[]> {
        const work: Work[] = []
        const groups = model.groups.filter(include)
        for (const group of groups)
            work.push(
                ...(await this.planGroup(group, model.users, group.roster.has(user.id), user)),
            )
        const relevant = model.spaces.filter(({ group }) =>
            group ? groups.includes(group) : groups.some(({ name }) => name === this.exec),
        )
        let requiresExecGroup = false
        for (const space of relevant) {
            const required = space.group
                ? space.group.roster.has(user.id)
                : groups.some(({ name, roster }) => name === this.exec && roster.has(user.id))
            work.push(...(await this.planSpace(space, model, required, user)))
            requiresExecGroup ||= required
        }
        const exec = model.groups[0]
        if (requiresExecGroup && !groups.includes(exec))
            work.push(
                ...(await this.planGroup(exec, model.users, true, user)).filter(
                    ({ change }) => change.blocking,
                ),
            )
        return work
    }

    private async reconcile(
        user: User,
        include: (group: GroupSpec) => boolean = () => true,
        previousEmail?: string,
        setRole = false,
    ): Promise<ServiceResult> {
        const model = await this.model()
        const id = await this.ws.memberId(user.email)
        const previous = previousEmail && (await this.ws.memberId(previousEmail))
        const eligible = model.groups.some(({ roster }) => roster.has(user.id))
        if (!eligible) {
            const leaving = new Set(
                [id, previous].filter((id): id is string => !!id && id !== this.ws.actor),
            )
            return this.applyAction([...leaving].map((id) => this.workspaceRemoval(id, user)))
        }
        const work = await this.personPlan(model, user, include)
        if (setRole && id) work.push(this.workspaceRoleChange(id, user, await this.roleOf(user)))
        if (previous && previous !== id && previous !== this.ws.actor) {
            const removal = this.workspaceRemoval(previous, user)
            work.push({
                ...removal,
                apply: async () => {
                    if ((await this.ws.memberId(user.email)) !== previous) await removal.apply!()
                },
            })
        }
        return this.applyAction(work, model)
    }

    private async roleOf(user: User): Promise<WorkspaceRole> {
        return user.status === 'active' && user.execRole ? 'owner' : this.ws.nonOwnerRole()
    }

    private workspaceRemoval(id: string, user?: User): Work {
        return this.work(
            'remove_from_workspace',
            id,
            `${user?.email ?? id} should not be in the Notion workspace`,
            undefined,
            user?.id,
            () => this.ws.removeFromWorkspace(id),
        )
    }

    private workspaceRoleChange(id: string, user: User, role: WorkspaceRole): Work {
        return this.work(
            'set_workspace_role',
            user.email,
            `${user.email} should be a workspace ${role}`,
            undefined,
            user.id,
            () => this.ws.setWorkspaceRole(id, role),
        )
    }

    private get exec() {
        return this.env.NOTION_EXEC_GROUP_NAME
    }
    private get design() {
        return this.env.NOTION_DESIGN_TEAM_NAME
    }

    private async model(): Promise<Model> {
        const { users, teams, assignments } = await (this.stateLoad ??= this.db.getState())
        const communications = this.env.NOTION_COMMUNICATIONS_TEAMSPACE_NAME
        const administrative = this.env.NOTION_ADMINISTRATIVE_TEAMSPACE_NAME
        const names = [
            this.exec,
            this.design,
            communications,
            administrative,
            ...teams.map(({ name }) => name),
        ]
        if (
            names.some((name) => !name?.trim()) ||
            new Set(names.map((name) => lc(name.trim()))).size !== names.length
        )
            throw new ServiceError(
                SERVICE,
                'NOTION_FORBIDDEN',
                false,
                'Set distinct Notion names for Executive Board, Design Team, Communications, Administrative, and each D1 team',
            )

        const byTeam = new Map(
            teams.map(({ id, name }) => [
                id,
                { name, teamId: id, roster: new Map<string, TeamspaceRole>() },
            ]),
        )
        const design: GroupSpec = { name: this.design, roster: new Map() }
        const exec: GroupSpec = { name: this.exec, roster: new Map() }
        const active = new Map(
            users.filter(({ status }) => status === 'active').map((user) => [user.id, user]),
        )
        for (const [id, user] of active) if (user.execRole) exec.roster.set(id, 'owner')
        for (const { userId, teamId, isLead, vertical } of assignments) {
            const team = byTeam.get(teamId)
            if (!active.has(userId) || !team) continue
            if (isLead || !team.roster.has(userId))
                team.roster.set(userId, isLead ? 'owner' : 'member')
            if (vertical === 'design' && (isLead || !design.roster.has(userId)))
                design.roster.set(userId, isLead ? 'owner' : 'member')
        }
        const open: GroupSpec[] = [...byTeam.values(), design]
        return {
            users,
            groups: [exec, ...open],
            spaces: [
                ...open.map((group): SpaceSpec => ({
                    name: group.name,
                    teamId: group.teamId,
                    group,
                    access: 'open',
                })),
                { name: communications, access: 'closed' },
                { name: administrative, access: 'closed' },
            ],
        }
    }

    private phase({ kind }: NeededChange): number {
        if (prerequisites.has(kind)) return 0
        if (kind === 'set_group_owner') return 1
        if (kind === 'set_group_member' || kind === 'set_member') return 2
        if (kind === 'remove_group_member') return 3
        if (kind === 'set_teamspace_group' || kind === 'set_teamspace_access') return 4
        if (kind === 'remove_from_workspace') return 6
        return 5
    }

    private async applyAction(work: Work[], model?: Model): Promise<ServiceResult> {
        const unique = work.filter(
            ({ change }, i) => !work.slice(0, i).some((item) => matches(item.change, change)),
        )
        const blocked = unique.filter(({ change }) => change.blocking).map(({ change }) => change)
        if (blocked.length) return { changes: blocked, failed: true }
        const attaching = new Set(
            unique
                .filter(({ change }) => change.kind === 'set_teamspace_group')
                .map(({ groupId }) => groupId),
        )
        if (model && attaching.size) {
            const groups = (await this.ws.groups()).filter(({ id }) => attaching.has(id))
            for (const group of groups) {
                const spec = model.groups.find(({ name }) => lc(name) === lc(group.name))!
                const drift = await this.planGroup(spec, model.users, true)
                blocked.push(
                    ...drift
                        .filter(
                            ({ change }) =>
                                (change.kind === 'group_access' ||
                                    change.kind === 'remove_group_member') &&
                                !unique.some((item) => matches(item.change, change)),
                        )
                        .map(({ change }) => ({ ...change, blocking: true })),
                )
            }
        }
        if (blocked.length) return { changes: blocked, failed: true }
        for (const { apply } of unique.sort((a, b) => this.phase(a.change) - this.phase(b.change)))
            await apply!()
        return this.done()
    }

    private done(changes: NeededChange[] = []): ServiceResult {
        return { changes, failed: false }
    }

    private work(
        kind: string,
        target: string,
        reason: string,
        teamId?: string,
        userId?: string,
        apply?: () => Promise<void>,
    ): Work {
        return {
            change: {
                service: this.name,
                kind,
                target,
                reason,
                teamId,
                userId,
                fixable: !!apply,
                blocking: manual.has(kind) || prerequisites.has(kind),
            },
            apply,
        }
    }
}
