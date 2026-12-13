import type { MembershipState, Team, User } from '../db/access'
import { Service, ServiceError } from '../service'
import type { FailedChange, FixServiceResult, NeededChange, ServiceResult } from '../service'
import { NotionWorkspace, SERVICE } from './notion-api'
import type { Teamspace, TeamspaceRole, WorkspaceRole } from './notion-api'

// Blocking and manual flags are fixed by kind. A change without a teamId is about the exec
// teamspace, or the workspace as a whole.
type KindInfo = { blocking?: true; manual?: true }
const kinds = {
    account_setup: { blocking: true, manual: true },
    create_teamspace: { blocking: true },
    restore_teamspace: { blocking: true },
    duplicate_teamspace: { blocking: true, manual: true },
    teamspace_conflict: { blocking: true, manual: true },
    unowned_teamspace: { blocking: true, manual: true },
    set_member: {},
    remove_member: {},
    remove_from_workspace: {},
    set_workspace_role: {},
    archive_teamspace: {},
} satisfies Record<string, KindInfo>
export type NotionChangeKind = keyof typeof kinds

const infoOf = (kind: string): KindInfo | undefined =>
    Object.hasOwn(kinds, kind) ? (kinds as Record<string, KindInfo>)[kind] : undefined

const lc = (value: string) => value.toLowerCase()

// What the service account can't do until a person fixes its setup (or its login email arrives).
const SETUP_CODES = new Set([
    'NOTION_LOGGING_IN',
    'NOTION_LOGIN_FAILED',
    'NOTION_SESSION_EXPIRED',
    'NOTION_FORBIDDEN',
    'NOTION_UNKNOWN_PLAN',
])

/** A teamspace D1 defines (a team's, or the exec one), and who belongs on it, by D1 user ID. */
type Slot = {
    name: string
    teamId?: string
    roster: Map<string, { user: User; role: TeamspaceRole }>
}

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
 * D1 defines access; Notion users are matched to D1 users by email, and teamspaces to teams by
 * name. Every active member of a team (any vertical) is on its teamspace, leads as owners; active
 * execs are on the exec teamspace. Anyone in neither is removed from the workspace. Execs are
 * workspace owners, everyone else the plan's non-owner role.
 */
export class NotionService extends Service {
    readonly name = SERVICE

    private readonly ws = new NotionWorkspace(this.env)

    // Actions

    async addUserToTeam(user: User, team: Team): Promise<ServiceResult> {
        return this.grant(user, (slot) => slot.teamId === team.id)
    }

    async removeUserFromTeam(user: User, team: Team): Promise<ServiceResult> {
        return this.revoke(user, { name: team.name, teamId: team.id })
    }

    /** Notion access comes with a team or exec role, so a new user gets nothing yet. */
    async onboardUser(_user: User): Promise<ServiceResult> {
        return this.done([])
    }

    async deactivateUser(user: User): Promise<ServiceResult> {
        return this.revoke(user)
    }

    async updateUser(before: User, after: User): Promise<ServiceResult> {
        if (lc(before.email) === lc(after.email)) return this.done([])
        return this.grant(after, () => true, before)
    }

    /** Every exec role gets the same Notion access. */
    async makeExec(user: User): Promise<ServiceResult> {
        return this.grant(user, (slot) => !slot.teamId)
    }

    /** Off the exec teamspace, and no longer a workspace owner. */
    async removeExec(user: User): Promise<ServiceResult> {
        return this.revoke(user, { name: this.env.EXEC_TEAM_NAME }, true)
    }

    /** Never adopts a teamspace from elsewhere, or an archived one: its members and pages come with it. */
    async createTeam(team: Team): Promise<ServiceResult> {
        if ((await this.ws.teamspacesNamed(team.name)).length) {
            const reason = `A Notion teamspace named ${team.name} already exists (maybe archived); rename or archive it, or rename the team`
            return {
                changes: [
                    this.change('teamspace_conflict', team.name, reason, { teamId: team.id }),
                ],
                failed: true,
            }
        }
        await this.ws.createTeamspace(team.name)
        return this.done([])
    }

    /** Archives the teamspace (Notion has no permanent delete); members left with no access leave the workspace. */
    async deleteTeam(team: Team): Promise<ServiceResult> {
        const people = await this.people()
        const teamspaces = (await this.ws.teamspacesNamed(team.name)).filter((t) => !t.archived)
        const leaving = new Set<string>()
        for (const { id } of teamspaces)
            for (const notionId of (await this.ws.teamspaceMembers(id)).keys()) {
                const user = people.get(notionId)
                if (user && notionId !== this.ws.actor && !(await this.keepsAccess(user)))
                    leaving.add(notionId)
            }
        for (const { id } of teamspaces) await this.ws.setArchived(id, true)
        for (const notionId of leaving) await this.ws.removeFromWorkspace(notionId)
        return this.done([])
    }

    // Syncs

    async syncTeam(team: Team): Promise<ServiceResult> {
        return this.done((await this.audit()).filter((change) => change.teamId === team.id))
    }

    async syncUser(user: User): Promise<ServiceResult> {
        const names = new Set(
            (await this.slots()).filter((s) => s.roster.has(user.id)).map((s) => lc(s.name)),
        )
        return this.done(
            (await this.audit()).filter(
                (c) =>
                    c.userId === user.id ||
                    (c.kind.endsWith('_teamspace') && names.has(lc(c.target))),
            ),
        )
    }

    async syncService(): Promise<ServiceResult> {
        return this.done(await this.audit())
    }

    /** Everything that differs from D1. Changes nothing. */
    private async audit(): Promise<NeededChange[]> {
        const people = await this.people()
        const members = await this.ws.members()
        const stray = (
            kind: NotionChangeKind,
            notionId: string,
            where: string,
            teamId?: string,
        ) => {
            const user = people.get(notionId)
            const label = user?.email ?? members.get(notionId)?.emails[0] ?? notionId
            const reason = `${label} is in ${where} but should not be${user ? '' : ' (not in database)'}`
            return this.change(kind, notionId, reason, { teamId, userId: user?.id })
        }

        const needed: NeededChange[] = []
        const slots = await this.slots()
        for (const slot of slots) {
            const { name, teamId, roster } = slot
            const teamspace = await this.resolve(slot)
            if ('kind' in teamspace) {
                needed.push(teamspace)
                continue
            }
            const current = await this.ws.teamspaceMembers(teamspace.id)
            for (const { user, role } of roster.values()) {
                const has = current.get((await this.ws.memberId(user.email)) ?? '')
                if (has === role) continue
                const reason = has
                    ? `${user.email} should be a teamspace ${role} of ${name}`
                    : `${user.email} should be in ${name}`
                needed.push(
                    this.change('set_member', user.email, reason, { teamId, userId: user.id }),
                )
            }
            for (const id of current.keys()) {
                const user = people.get(id)
                if (id !== this.ws.actor && !(user && roster.has(user.id)))
                    needed.push(stray('remove_member', id, name, teamId))
            }
        }

        for (const [id, { role }] of members) {
            const user = people.get(id)
            if (id === this.ws.actor) continue
            if (!(user && (await this.keepsAccess(user)))) {
                needed.push(stray('remove_from_workspace', id, 'the Notion workspace'))
                continue
            }
            const wanted = await this.roleOf(user)
            if (role !== wanted)
                needed.push(
                    this.change(
                        'set_workspace_role',
                        user.email,
                        `${user.email} should be a workspace ${wanted}, not ${role}`,
                        { userId: user.id },
                    ),
                )
        }

        const names = new Set(slots.map((slot) => lc(slot.name)))
        for (const { id, name, archived, isDefault } of (await this.ws.teamspaces()).values()) {
            if (!archived && !isDefault && !names.has(lc(name)))
                needed.push(
                    this.change('archive_teamspace', id, `${name} has no team in the database`),
                )
        }
        return needed
    }

    override setupChange(error: unknown): NeededChange | undefined {
        if (!(error instanceof ServiceError && SETUP_CODES.has(error.code)) || this.ws.wrote)
            return undefined
        return this.change('account_setup', error.code, error.message)
    }

    // Fixes

    /** Teamspaces before their members. */
    override orderFixes(changes: NeededChange[]): NeededChange[] {
        const phase = ({ kind }: NeededChange) => (kind.endsWith('_teamspace') ? 0 : 1)
        return [...changes].sort((a, b) => phase(a) - phase(b))
    }

    async autoFix(changes: NeededChange[]): Promise<FixServiceResult> {
        const failedChanges: FailedChange[] = []
        const rejected = changes.filter((change) => {
            const info = infoOf(change.kind)
            return change.service !== this.name || !info || info.manual
        })
        const eligible = changes.filter((change) => !rejected.includes(change))
        const finish = (): FixServiceResult => ({
            changes: [],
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

        for (const change of this.orderFixes(valid)) {
            await this.fix(change).catch((error) =>
                failedChanges.push({
                    change,
                    error: error instanceof Error ? error : new Error(String(error)),
                }),
            )
        }
        return finish()
    }

    private async fix(change: NeededChange): Promise<void> {
        const slot = async () => {
            const found = (await this.slots()).find((s) => s.teamId === change.teamId)
            if (!found) throw new StaleNeededChangeError(change)
            return found
        }
        const teamspace = async () => {
            const found = await this.resolve(await slot())
            if ('kind' in found) throw new StaleNeededChangeError(change)
            return found
        }

        switch (change.kind) {
            case 'create_teamspace':
            case 'restore_teamspace': {
                const blocked = await this.ensure(await slot())
                if (blocked) throw new Error(blocked.reason)
                return
            }
            case 'set_member': {
                const member = (await slot()).roster.get(change.userId ?? '')
                if (!member) throw new StaleNeededChangeError(change)
                const { failed } = await this.grant(member.user, (s) => s.teamId === change.teamId)
                if (failed) throw new StaleNeededChangeError(change)
                return
            }
            case 'remove_member':
                return this.ws.removeTeamspaceMember((await teamspace()).id, change.target)
            case 'remove_from_workspace':
                return this.ws.removeFromWorkspace(change.target)
            case 'set_workspace_role': {
                const notionId = await this.ws.memberId(change.target)
                const user = notionId && (await this.people()).get(notionId)
                if (!user) throw new StaleNeededChangeError(change)
                return this.ws.setWorkspaceRole(notionId, await this.roleOf(user))
            }
            case 'archive_teamspace':
                return this.ws.setArchived(change.target, true)
            default:
                throw new Error(`${change.kind} can't be fixed automatically`)
        }
    }

    // Helpers

    /**
     * Puts the user on every slot `on` picks that they belong on, after checking each teamspace
     * exists. With `previous`, their old account then leaves the workspace. Everything is read
     * before the first write.
     */
    private async grant(user: User, on: (slot: Slot) => boolean, previous?: User) {
        const resolved: { slot: Slot; teamspace: Teamspace }[] = []
        const blocked: NeededChange[] = []
        for (const slot of (await this.slots()).filter((s) => on(s) && s.roster.has(user.id))) {
            const teamspace = await this.resolve(slot)
            if ('kind' in teamspace) blocked.push(teamspace)
            else resolved.push({ slot, teamspace })
        }
        if (blocked.length) return { changes: blocked, failed: true }

        // A new member gets their role, and an exec is made owner; anyone else keeps theirs
        // (syncs report a wrong one).
        const joining = resolved.length > 0 && !(await this.ws.memberId(user.email))
        const role = joining || user.execRole ? await this.roleOf(user) : undefined
        const oldId = previous && (await this.ws.memberId(previous.email))
        for (const { teamspace } of resolved) await this.ws.teamspaceMembers(teamspace.id)

        const notionId = resolved.length ? await this.ws.userIdFor(user.email) : undefined
        for (const { slot, teamspace } of resolved)
            await this.ws.setTeamspaceMember(
                teamspace.id,
                notionId!,
                slot.roster.get(user.id)!.role,
            )
        if (notionId && role && notionId !== this.ws.actor)
            await this.ws.setWorkspaceRole(notionId, role)
        if (oldId && oldId !== notionId && oldId !== this.ws.actor)
            await this.ws.removeFromWorkspace(oldId)
        return this.done([])
    }

    /**
     * Takes the user off the slot's teamspaces (and with `demote`, down to the non-owner role), or
     * out of the workspace once they have no access. Everything is read before the first write.
     */
    private async revoke(user: User, slot?: Omit<Slot, 'roster'>, demote = false) {
        const notionId = await this.ws.memberId(user.email)
        if (!notionId || notionId === this.ws.actor) return this.done([])
        if (!(await this.keepsAccess(user))) {
            await this.ws.removeFromWorkspace(notionId)
            return this.done([])
        }
        const role = demote ? await this.roleOf(user) : undefined
        const named = slot ? await this.ws.teamspacesNamed(slot.name) : []
        const teamspaces = named.filter((t) => !t.archived)
        const blocked = []
        for (const teamspace of teamspaces) {
            const change = await this.unowned(teamspace, slot?.teamId)
            if (change) blocked.push(change)
        }
        if (blocked.length) return { changes: blocked, failed: true }

        for (const { id } of teamspaces) await this.ws.removeTeamspaceMember(id, notionId)
        if (role) await this.ws.setWorkspaceRole(notionId, role)
        return this.done([])
    }

    /** Active execs own the workspace, like GitHub org owners; everyone else gets the plan's other role. */
    private async roleOf(user: User): Promise<WorkspaceRole> {
        return user.status === 'active' && user.execRole ? 'owner' : this.ws.nonOwnerRole()
    }

    /**
     * Only a teamspace's owners can change its members, so the service account has to be one; a
     * teamspace made outside the portal may not have it.
     */
    private async unowned(teamspace: Teamspace, teamId?: string) {
        if ((await this.ws.teamspaceMembers(teamspace.id)).get(this.ws.actor) === 'owner')
            return undefined
        const reason = `Make ${this.env.NOTION_SERVICE_EMAIL} an owner of the ${teamspace.name} teamspace, so the portal can manage its members`
        return this.change('unowned_teamspace', teamspace.name, reason, { teamId })
    }

    /** The slot's one active teamspace the service account owns, or the change that would give it one. */
    private async resolve({ name, teamId }: Slot): Promise<Teamspace | NeededChange> {
        const named = await this.ws.teamspacesNamed(name)
        const active = named.filter((t) => !t.archived)
        if (active.length === 1) return (await this.unowned(active[0], teamId)) ?? active[0]
        // Several (even all archived) are ambiguous: a person picks the one to keep.
        if (named.length > 1)
            return this.change(
                'duplicate_teamspace',
                name,
                `Several Notion teamspaces are named ${name}; archive or rename the extras`,
                { teamId },
            )
        return named.length
            ? this.change('restore_teamspace', name, `${name}'s Notion teamspace is archived`, {
                  teamId,
              })
            : this.change('create_teamspace', name, `${name} has no Notion teamspace`, { teamId })
    }

    /** Creates or restores the slot's teamspace; returns the change if a person has to step in. */
    private async ensure(slot: Slot): Promise<NeededChange | undefined> {
        const found = await this.resolve(slot)
        if (!('kind' in found)) return undefined
        if (found.kind === 'create_teamspace') await this.ws.createTeamspace(slot.name)
        else if (found.kind === 'restore_teamspace')
            await this.ws.setArchived((await this.ws.teamspacesNamed(slot.name))[0].id, false)
        else return found
        return undefined
    }

    /** Every team's slot (leads as owners, everyone else on the team as members), then exec's. */
    private async slots(): Promise<Slot[]> {
        const { users, teams, assignments } = await this.state()
        const active = new Map(users.filter((u) => u.status === 'active').map((u) => [u.id, u]))
        const slots: Slot[] = teams.map(({ name, id }) => ({ name, teamId: id, roster: new Map() }))
        for (const { userId, teamId, isLead } of assignments) {
            const user = active.get(userId)
            const roster = slots.find((slot) => slot.teamId === teamId)?.roster
            if (user && roster && (isLead || !roster.has(userId)))
                roster.set(userId, { user, role: isLead ? 'owner' : 'member' })
        }
        const execs = [...active.values()].filter((user) => user.execRole)
        slots.push({
            name: this.env.EXEC_TEAM_NAME,
            roster: new Map(execs.map((user) => [user.id, { user, role: 'member' }])),
        })
        return slots
    }

    private async keepsAccess(user: User): Promise<boolean> {
        return (await this.slots()).some((slot) => slot.roster.has(user.id))
    }

    /** Workspace members who are D1 users, by Notion user ID. */
    private async people(): Promise<Map<string, User>> {
        const { users } = await this.state()
        const people = new Map<string, User>()
        for (const [id, { emails }] of await this.ws.members()) {
            const user = users.find((u) => emails.includes(lc(u.email)))
            if (user) people.set(id, user)
        }
        return people
    }

    // D1 is read once per RPC; autoFix clears it before validating.
    private stateLoad?: Promise<MembershipState>

    private state(): Promise<MembershipState> {
        return (this.stateLoad ??= this.db.getState().catch((error) => {
            this.stateLoad = undefined
            throw error
        }))
    }

    private done(changes: NeededChange[]): ServiceResult {
        return { changes, failed: false }
    }

    private change(
        kind: NotionChangeKind,
        target: string,
        reason: string,
        ids: { teamId?: string; userId?: string } = {},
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
