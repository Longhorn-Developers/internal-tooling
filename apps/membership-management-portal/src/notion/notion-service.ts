import type { MembershipState, Team, User } from '../db/access'
import type { Vertical } from '../db/schema'
import { Service } from '../service'
import type {
    ExecRole,
    FailedChange,
    FixServiceResult,
    NeededChange,
    ServiceResult,
} from '../service'
import { NotionWorkspace } from './notion-api'
import type { Teamspace, TeamspaceRole } from './notion-api'

// Subject controls syncTeam/syncUser scope. Blocking and manual flags are fixed by kind.
type Subject = 'team' | 'member' | 'other'
type KindInfo = { subject: Subject; blocking?: true; manual?: true }
const kinds = {
    create_teamspace: { subject: 'team', blocking: true },
    restore_teamspace: { subject: 'team', blocking: true },
    duplicate_teamspace: { subject: 'team', blocking: true, manual: true },
    add_teamspace_member: { subject: 'team' },
    set_teamspace_role: { subject: 'team' },
    remove_teamspace_member: { subject: 'team' },
    create_exec_teamspace: { subject: 'other', blocking: true },
    restore_exec_teamspace: { subject: 'other', blocking: true },
    duplicate_exec_teamspace: { subject: 'other', blocking: true, manual: true },
    add_exec_member: { subject: 'member' },
    remove_exec_member: { subject: 'member' },
    remove_from_workspace: { subject: 'member' },
    unknown_member: { subject: 'other', manual: true },
    extra_teamspace: { subject: 'other', manual: true },
} satisfies Record<string, KindInfo>
export type NotionChangeKind = keyof typeof kinds

const infoOf = (kind: string): KindInfo | undefined =>
    Object.hasOwn(kinds, kind) ? (kinds as Record<string, KindInfo>)[kind] : undefined

const lc = (value: string) => value.toLowerCase()

type Ids = { teamId?: string; userId?: string }
// D1 user ID -> the teamspace role they should have
type Roster = Map<string, TeamspaceRole>
// Where a teamspace stands: usable, or the change that would make it usable.
type Resolved = { teamspace?: Teamspace; problem?: 'create' | 'restore' | 'duplicate' }

// Fixes per autoFix call; the rest are returned to resubmit.
const FIX_LIMIT = 25

export class StaleNeededChangeError extends Error {
    constructor(public readonly change: NeededChange) {
        super(`${change.kind}: ${change.target} is no longer a required correction`)
    }
}

const sameChange = (a: NeededChange, b: NeededChange) =>
    a.service === b.service &&
    a.kind === b.kind &&
    a.target === b.target &&
    a.teamId === b.teamId &&
    a.userId === b.userId

/**
 * D1 defines access; Notion users are matched to D1 users by email and teamspaces to teams by
 * name. Every active member of a team (any vertical) is on its teamspace, leads as teamspace
 * owners; active execs are on the exec teamspace. Accounts D1 doesn't know are only reported:
 * removing someone from the workspace can lose their private pages.
 *
 * With NOTION_ADD_ONLY set, nothing is ever taken away: no removals, no demotions and no
 * archiving, in actions or in what syncs report. Use it to adopt a workspace whose members
 * D1 doesn't fully describe yet.
 */
export class NotionService extends Service {
    readonly name = 'notion'

    private readonly ws = new NotionWorkspace(this.env)

    // Actions

    async addUserToTeam(
        user: User,
        team: Team,
        _vertical: Vertical,
        _isLead: boolean,
    ): Promise<ServiceResult> {
        const { teamspace, needed } = await this.checkTeamspace(team.name, { teamId: team.id })
        if (!teamspace) return { changes: needed, failed: true }

        // D1 already has the new assignment; the role covers every vertical on the team.
        const role = (await this.roster(team.id)).get(user.id) ?? 'member'
        await this.setMember(teamspace, await this.ws.userIdFor(user.email), role)
        return this.done([])
    }

    async removeUserFromTeam(user: User, team: Team): Promise<ServiceResult> {
        if (this.addOnly) return this.done([])
        const notionId = await this.ws.findUserId(user.email)
        if (!notionId || notionId === this.actor) return this.done([])
        if (!(await this.keepsAccess(user))) {
            await this.ws.removeFromWorkspace(notionId)
            return this.done([])
        }

        for (const teamspace of await this.ws.teamspacesNamed(team.name)) {
            await this.ws.removeTeamspaceMember(teamspace.id, notionId)
        }
        return this.done([])
    }

    /** Notion access comes with a team or exec role, so a new user gets nothing yet. */
    async onboardUser(_user: User): Promise<ServiceResult> {
        return this.done([])
    }

    async deactivateUser(user: User): Promise<ServiceResult> {
        if (this.addOnly) return this.done([])
        const notionId = await this.ws.findUserId(user.email)
        if (notionId && notionId !== this.actor) await this.ws.removeFromWorkspace(notionId)
        return this.done([])
    }

    async updateUser(before: User, after: User): Promise<ServiceResult> {
        if (lc(before.email) === lc(after.email)) return this.done([])

        const oldId = this.addOnly ? null : await this.ws.findUserId(before.email)
        if (oldId && oldId !== this.actor) await this.ws.removeFromWorkspace(oldId)
        return this.setupUser(after)
    }

    /** Every exec role gets the same Notion access, so the previous role doesn't matter. */
    async makeExec(
        user: User,
        _execRole: ExecRole,
        _previousRole?: ExecRole,
    ): Promise<ServiceResult> {
        const { teamspace, needed } = await this.checkTeamspace(this.execName, {}, 'exec')
        if (!teamspace) return { changes: needed, failed: true }

        await this.setMember(teamspace, await this.ws.userIdFor(user.email), 'member')
        return this.done([])
    }

    async removeExec(user: User, _execRole: ExecRole): Promise<ServiceResult> {
        if (this.addOnly) return this.done([])
        const notionId = await this.ws.findUserId(user.email)
        if (!notionId || notionId === this.actor) return this.done([])
        if (!(await this.keepsAccess(user))) {
            await this.ws.removeFromWorkspace(notionId)
            return this.done([])
        }

        for (const teamspace of await this.ws.teamspacesNamed(this.execName)) {
            await this.ws.removeTeamspaceMember(teamspace.id, notionId)
        }
        return this.done([])
    }

    async createTeam(team: Team): Promise<ServiceResult> {
        const { needed } = await this.ensureTeamspace(team.name, { teamId: team.id })
        return needed.length ? { changes: needed, failed: true } : this.done([])
    }

    /** Archives the teamspace; Notion has no permanent delete. Members stay in the workspace. */
    async deleteTeam(team: Team): Promise<ServiceResult> {
        if (this.addOnly) return this.done([])
        const active = (await this.ws.teamspacesNamed(team.name)).filter((t) => !t.archived)
        if (active.length > 1) {
            return {
                changes: [
                    this.change(
                        'duplicate_teamspace',
                        team.name,
                        `Several active teamspaces are named ${team.name}; archive the right one by hand`,
                        { teamId: team.id },
                    ),
                ],
                failed: true,
            }
        }
        if (active[0]) await this.ws.archiveTeamspace(active[0].id)
        return this.done([])
    }

    async syncTeam(team: Team): Promise<ServiceResult> {
        return this.done(
            (await this.audit()).filter(
                (change) => change.teamId === team.id && infoOf(change.kind)?.subject === 'team',
            ),
        )
    }

    async syncUser(user: User): Promise<ServiceResult> {
        return this.done((await this.audit()).filter((change) => change.userId === user.id))
    }

    async syncService(): Promise<ServiceResult> {
        return this.done(await this.audit())
    }

    /** Teamspaces before memberships, so index.ts's limit never defers a teamspace behind its members. */
    override orderFixes(changes: NeededChange[]): NeededChange[] {
        const first = ({ kind }: NeededChange) => (/^(create|restore)_/.test(kind) ? 0 : 1)
        return [...changes].sort((a, b) => first(a) - first(b))
    }

    async autoFix(changes: NeededChange[]): Promise<FixServiceResult> {
        const failedChanges: FailedChange[] = []
        const deferred: NeededChange[] = []
        const rejected = changes.filter((change) => {
            const info = infoOf(change.kind)
            return change.service !== this.name || !info || info.manual
        })
        const eligible = changes.filter((change) => !rejected.includes(change))
        const finish = (): FixServiceResult => ({
            changes: deferred,
            failed: failedChanges.length > 0,
            failedChanges,
            rejected,
        })
        if (!eligible.length) return finish()

        // Only make changes a fresh audit still asks for.
        this.stateLoad = undefined
        const current = await this.audit()
        const valid = eligible.filter((change, i) => {
            const needed =
                current.some((c) => c.fixable && sameChange(c, change)) &&
                !eligible.slice(0, i).some((earlier) => sameChange(earlier, change))
            if (!needed) failedChanges.push({ change, error: new StaleNeededChangeError(change) })
            return needed
        })

        // Teamspaces first, since memberships need them.
        const ordered = this.orderFixes(valid)
        deferred.push(...ordered.slice(FIX_LIMIT))
        for (const change of ordered.slice(0, FIX_LIMIT)) {
            await this.fix(change).catch((error) =>
                failedChanges.push({
                    change,
                    error: error instanceof Error ? error : new Error(String(error)),
                }),
            )
        }
        return finish()
    }

    // Audit

    /** Everything that differs from D1. Changes nothing. */
    private async audit(): Promise<NeededChange[]> {
        const needed: NeededChange[] = []
        const { users, teams } = await this.state()
        const byEmail = new Map(users.map((user) => [lc(user.email), user]))

        const owned = new Set([lc(this.execName)])
        for (const team of teams) {
            owned.add(lc(team.name))
            const ids = { teamId: team.id }
            const { teamspace, needed: setup } = await this.checkTeamspace(team.name, ids)
            needed.push(...setup)
            if (teamspace) {
                needed.push(
                    ...(await this.checkMembers(teamspace, await this.roster(team.id), byEmail, {
                        add: 'add_teamspace_member',
                        role: 'set_teamspace_role',
                        remove: 'remove_teamspace_member',
                        ids,
                    })),
                )
            }
        }

        const exec = await this.checkTeamspace(this.execName, {}, 'exec')
        needed.push(...exec.needed)
        if (exec.teamspace) {
            const execs: Roster = new Map(
                users
                    .filter((user) => user.status === 'active' && user.execRole)
                    .map((user) => [user.id, 'member']),
            )
            needed.push(
                ...(await this.checkMembers(exec.teamspace, execs, byEmail, {
                    add: 'add_exec_member',
                    role: 'add_exec_member',
                    remove: 'remove_exec_member',
                })),
            )
        }

        for (const member of await this.ws.workspaceMembers()) {
            if (member.userId === this.actor) continue
            const user = member.emails.map((email) => byEmail.get(lc(email))).find(Boolean)
            const label = member.emails[0] || member.userId
            if (!user) {
                needed.push(
                    this.change(
                        'unknown_member',
                        label,
                        `${label} is in the Notion workspace but not in the database`,
                    ),
                )
            } else if (!this.addOnly && !(await this.keepsAccess(user))) {
                needed.push(
                    this.change(
                        'remove_from_workspace',
                        label,
                        `${label} is in the Notion workspace without a team or exec role`,
                        { userId: user.id },
                    ),
                )
            }
        }

        for (const teamspace of await this.ws.teamspaces()) {
            if (teamspace.archived || teamspace.isDefault || owned.has(lc(teamspace.name))) continue
            needed.push(
                this.change(
                    'extra_teamspace',
                    teamspace.name,
                    `${teamspace.name} has no team in the database; archive it or add the team`,
                ),
            )
        }

        return needed.filter(
            (change, i) => needed.findIndex((other) => sameChange(change, other)) === i,
        )
    }

    private async checkMembers(
        teamspace: Teamspace,
        roster: Roster,
        byEmail: Map<string, User>,
        kind: {
            add: NotionChangeKind
            role: NotionChangeKind
            remove: NotionChangeKind
            ids?: Ids
        },
    ): Promise<NeededChange[]> {
        const { users } = await this.state()
        const usersById = new Map(users.map((user) => [user.id, user]))
        const members = await this.ws.teamspaceMembers(teamspace.id)
        const needed: NeededChange[] = []
        const wanted = new Set<string>() // Notion user IDs that belong

        for (const [userId, role] of roster) {
            const user = usersById.get(userId)
            if (!user) continue
            const notionId = await this.ws.findUserId(user.email)
            if (notionId) wanted.add(notionId)
            const current = notionId ? members.get(notionId) : undefined
            if (current === role || (this.addOnly && current === 'owner')) continue
            needed.push(
                this.change(
                    current ? kind.role : kind.add,
                    user.email,
                    current
                        ? `${user.email} should be a teamspace ${role} of ${teamspace.name}`
                        : `${user.email} should be in ${teamspace.name}`,
                    { ...kind.ids, userId },
                ),
            )
        }

        const emails = new Map(
            (await this.ws.workspaceMembers()).map((member) => [member.userId, member.emails[0]]),
        )
        for (const notionId of this.addOnly ? [] : members.keys()) {
            if (notionId === this.actor || wanted.has(notionId)) continue
            const email = emails.get(notionId)
            const user = email ? byEmail.get(lc(email)) : undefined
            needed.push(
                this.change(
                    kind.remove,
                    email ?? notionId,
                    `${email ?? notionId} is in ${teamspace.name} but should not be${user ? '' : ' (not in database)'}`,
                    { ...kind.ids, userId: user?.id },
                ),
            )
        }
        return needed
    }

    /** Whether a teamspace with this name can be used, and the change it needs if not. */
    private async checkTeamspace(
        name: string,
        ids: Ids,
        prefix: '' | 'exec' = '',
    ): Promise<{ teamspace?: Teamspace; needed: NeededChange[] }> {
        const { teamspace, problem } = await this.resolve(name)
        if (teamspace) return { teamspace, needed: [] }

        const kind = {
            create: prefix ? 'create_exec_teamspace' : 'create_teamspace',
            restore: prefix ? 'restore_exec_teamspace' : 'restore_teamspace',
            duplicate: prefix ? 'duplicate_exec_teamspace' : 'duplicate_teamspace',
        } satisfies Record<string, NotionChangeKind>
        const reason = {
            create: `${name} has no Notion teamspace`,
            restore: `${name}'s Notion teamspace is archived`,
            duplicate: `Several active Notion teamspaces are named ${name}; archive or rename the extras`,
        }
        const key = problem ?? 'create'
        return { needed: [this.change(kind[key], name, reason[key], ids)] }
    }

    private async resolve(name: string): Promise<Resolved> {
        const matches = await this.ws.teamspacesNamed(name)
        const active = matches.filter((t) => !t.archived)
        if (active.length === 1) return { teamspace: active[0] }
        if (active.length > 1) return { problem: 'duplicate' }
        return { problem: matches.length ? 'restore' : 'create' }
    }

    /** Creates or restores the teamspace; reports duplicates instead of guessing. */
    private async ensureTeamspace(
        name: string,
        ids: Ids,
        prefix: '' | 'exec' = '',
    ): Promise<{ teamspace?: Teamspace; needed: NeededChange[] }> {
        const { teamspace, problem } = await this.resolve(name)
        if (teamspace) return { teamspace, needed: [] }
        if (problem === 'duplicate') return this.checkTeamspace(name, ids, prefix)

        if (problem === 'restore') {
            const archived = (await this.ws.teamspacesNamed(name)).find((t) => t.archived)!
            await this.ws.restoreTeamspace(archived.id)
            return { teamspace: archived, needed: [] }
        }
        return { teamspace: await this.ws.createTeamspace(name, 'closed'), needed: [] }
    }

    // Fixes

    private async fix(change: NeededChange): Promise<void> {
        const { kind, target } = change
        const user = () => this.db.getUser(required(change.userId, change))
        const team = () => this.db.getTeam(required(change.teamId, change))
        const usable = async (name: string) => {
            const { teamspace } = await this.resolve(name)
            if (!teamspace) throw new StaleNeededChangeError(change)
            return teamspace
        }

        switch (kind) {
            case 'create_teamspace':
            case 'restore_teamspace': {
                const { needed } = await this.ensureTeamspace((await team()).name, {
                    teamId: change.teamId,
                })
                if (needed.length) throw new Error(needed[0].reason)
                return
            }
            case 'create_exec_teamspace':
            case 'restore_exec_teamspace': {
                const { needed } = await this.ensureTeamspace(this.execName, {}, 'exec')
                if (needed.length) throw new Error(needed[0].reason)
                return
            }
            case 'add_teamspace_member':
            case 'set_teamspace_role': {
                const { id, name } = await team()
                const member = await user()
                const role = (await this.roster(id)).get(member.id)
                if (!role) throw new StaleNeededChangeError(change)
                return this.ws.setTeamspaceMember(
                    (await usable(name)).id,
                    await this.ws.userIdFor(member.email),
                    role,
                )
            }
            case 'add_exec_member':
                return this.ws.setTeamspaceMember(
                    (await usable(this.execName)).id,
                    await this.ws.userIdFor((await user()).email),
                    'member',
                )
            case 'remove_teamspace_member':
            case 'remove_exec_member': {
                const name = kind === 'remove_exec_member' ? this.execName : (await team()).name
                const notionId = await this.ws.findUserId(target)
                if (!notionId || notionId === this.actor) return
                return this.ws.removeTeamspaceMember((await usable(name)).id, notionId)
            }
            case 'remove_from_workspace': {
                const notionId = await this.ws.findUserId(target)
                if (!notionId || notionId === this.actor) return
                return this.ws.removeFromWorkspace(notionId)
            }
            default:
                throw new Error(`${kind} can't be fixed automatically`)
        }
    }

    // Helpers

    private async setupUser(user: User): Promise<ServiceResult> {
        if (!(await this.keepsAccess(user))) return this.done([])

        const { teams, assignments } = await this.state()
        const changes: NeededChange[] = []
        let failed = false
        const add = (result: ServiceResult) => {
            failed ||= result.failed
            changes.push(...result.changes)
        }
        // One call per team: addUserToTeam reads every vertical's role from D1 itself.
        const assigned = new Map(
            assignments.filter((a) => a.userId === user.id).map((a) => [a.teamId, a]),
        )
        for (const team of teams) {
            const assignment = assigned.get(team.id)
            if (assignment) {
                add(await this.addUserToTeam(user, team, assignment.vertical, assignment.isLead))
            }
        }
        if (user.execRole) add(await this.makeExec(user, user.execRole))
        return { changes, failed }
    }

    /** Active users on the team (any vertical) and their teamspace role: leads are owners. */
    private async roster(teamId: string): Promise<Roster> {
        const { users, assignments } = await this.state()
        const active = new Set(users.filter((u) => u.status === 'active').map((u) => u.id))
        const roster: Roster = new Map()
        for (const { userId, teamId: assigned, isLead } of assignments) {
            if (assigned !== teamId || !active.has(userId)) continue
            if (isLead) roster.set(userId, 'owner')
            else if (!roster.has(userId)) roster.set(userId, 'member')
        }
        return roster
    }

    private async keepsAccess({ id, status, execRole }: User): Promise<boolean> {
        if (status !== 'active') return false
        return execRole != null || (await this.state()).assignments.some((a) => a.userId === id)
    }

    // D1 is read once per RPC; autoFix clears it before validating.
    private stateLoad?: Promise<MembershipState>

    private state(): Promise<MembershipState> {
        this.stateLoad ??= this.db.getState().catch((error) => {
            this.stateLoad = undefined
            throw error
        })
        return this.stateLoad
    }

    private get actor() {
        return this.env.NOTION_USER_ID
    }

    private get execName() {
        return this.env.NOTION_EXEC_TEAMSPACE || 'Exec'
    }

    private get addOnly() {
        return /^(1|true|yes)$/i.test(this.env.NOTION_ADD_ONLY ?? '')
    }

    /** Sets a teamspace role; in add-only mode an existing owner is never demoted. */
    private async setMember(teamspace: Teamspace, notionId: string, role: TeamspaceRole) {
        if (
            this.addOnly &&
            (await this.ws.teamspaceMembers(teamspace.id)).get(notionId) === 'owner'
        )
            return
        await this.ws.setTeamspaceMember(teamspace.id, notionId, role)
    }

    private done(changes: NeededChange[]): ServiceResult {
        return { changes, failed: false }
    }

    private change(
        kind: NotionChangeKind,
        target: string,
        reason: string,
        ids: Ids = {},
    ): NeededChange {
        const info: KindInfo = kinds[kind]
        return {
            service: this.name,
            kind,
            ...ids,
            target,
            reason,
            fixable: !info.manual,
            blocking: !!info.blocking,
        }
    }
}

function required<T>(value: T | undefined, change: NeededChange): T {
    if (value === undefined)
        throw new Error(`${change.kind} change for ${change.target} is missing an ID`)
    return value
}
