import type { MembershipState, Team, TeamUser, User } from '../db/access'
import type { Vertical } from '../db/schema'
import { Service, ServiceError } from '../service'
import type {
    ExecRole,
    FailedChange,
    FixServiceResult,
    NeededChange,
    ServiceResult,
} from '../service'
import { LinearApi, SERVICE } from './linear-api'
import type { LinearInvite, LinearMembership, LinearTeam, LinearUser } from './linear-api'
import {
    grantsAdmin,
    groupRows,
    hasEnded,
    isPending,
    norm,
    wantedTeamIds,
    wantsAccess,
} from './linear-members'
 
// ============================================================
// Naming
// A D1 team is the Linear team with the same name (case-insensitive), and a D1 user is the Linear
// user with the same email, so D1 doesn't have to store Linear ids. Linear picks each new team's key.
// ============================================================
 
// ============================================================
// Changes. `manual` ones need a person; `blocking` ones are things an action can't run without.
// ============================================================
 
const kinds = {
    // the API key or its setup
    missing_permissions: { blocking: true, manual: true },
    setup_conflict: { blocking: true, manual: true },
    // a user's account
    user_invite_pending: { blocking: true, manual: true },
    invite_user: { blocking: true },
    unsuspend_user: { blocking: true },
    cannot_suspend: { blocking: true, manual: true }, // blocks an action; a sync reports it as drift
    // entities
    create_team: { blocking: true },
    delete_team: {}, // never done unless a person passes it to autoFix
    // memberships
    add_team_member: {},
    remove_team_member: {},
    last_team_membership: { blocking: true, manual: true }, // blocks an action; a sync reports it as drift
    unknown_team_member: { manual: true },
    // access
    promote_admin: {},
    suspend_user: {},
    cancel_invite: {},
} satisfies Record<string, { blocking?: true; manual?: true }>
type Kind = keyof typeof kinds
 
// Order autoFix makes changes in: things before what depends on them, deletions last.
const fixOrder: Kind[] = [
    'create_team',
    'invite_user',
    'unsuspend_user',
    'add_team_member',
    'remove_team_member',
    'promote_admin',
    'cancel_invite',
    'suspend_user',
    'delete_team',
]
 
// autoFix makes at most this many changes per call, so a call stays well inside the Worker's request limits
const FIX_LIMIT = 40
 
const infoOf = (kind: string): { blocking?: true; manual?: true } | undefined =>
    Object.hasOwn(kinds, kind) ? (kinds as Record<string, {}>)[kind] : undefined
 
type Ids = { teamId?: string; userId?: string }
 
function change(kind: Kind, target: string, reason: string, ids: Ids = {}): NeededChange {
    const info: { blocking?: true; manual?: true } = kinds[kind]
    return {
        service: SERVICE,
        kind,
        target,
        reason,
        ...ids,
        fixable: !info.manual,
        blocking: !!info.blocking,
    }
}
 
function dedupe(changes: NeededChange[]): NeededChange[] {
    const seen = new Set<string>()
    return changes.filter((c) => {
        const key = [c.kind, norm(c.target), c.userId ?? '', c.teamId ?? ''].join('|')
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
}
 
/** The action ran (or had nothing to do). Non-blocking changes are things it noticed. */
const ok = (changes: NeededChange[] = []): ServiceResult => ({
    changes: dedupe(changes),
    failed: false,
})
/** The action did not run: something it needs is missing, and nothing was changed. */
const blocked = (changes: NeededChange[]): ServiceResult => ({
    changes: dedupe(changes),
    failed: true,
})
const isBlocked = (changes: NeededChange[]) => changes.some((c) => c.blocking)
 
const teamMissing = (name: string) =>
    new ServiceError(SERVICE, 'TEAM_MISSING', false, `Linear team "${name}" does not exist`)
const notInWorkspace = (email: string) =>
    new ServiceError(
        SERVICE,
        'USER_NOT_IN_WORKSPACE',
        false,
        `${email} isn't in the Linear workspace`,
    )
 
// ============================================================
// A snapshot of the workspace, loaded fresh at the start of every operation so something someone
// just did by hand is seen immediately. Fixes update it as they go.
// ============================================================
 
class Workspace {
    private constructor(
        readonly api: LinearApi,
        readonly viewer: LinearUser | undefined,
        readonly users: LinearUser[],
        readonly teams: LinearTeam[],
        readonly memberships: LinearMembership[],
        readonly invites: LinearInvite[],
        readonly problems: NeededChange[] = [],
    ) {}
 
    static async load(api: LinearApi): Promise<Workspace> {
        try {
            const [viewer, users, teams, memberships, invites] = await Promise.all([
                api.viewer(),
                api.users(),
                api.teams(),
                api.memberships(),
                api.invites(),
            ])
            const problems =
                viewer.admin || viewer.owner
                    ? []
                    : [
                          change(
                              'missing_permissions',
                              viewer.email,
                              `The API key belongs to ${viewer.email}, who isn't a Linear workspace admin. Use an admin's personal API key (Settings > Account > Security & access).`,
                          ),
                      ]
            return new Workspace(api, viewer, users, teams, memberships, invites, problems)
        } catch (e) {
            if (
                !(e instanceof ServiceError) ||
                !['LINEAR_UNAUTHORIZED', 'LINEAR_FORBIDDEN'].includes(e.code)
            ) {
                throw e
            }
            return new Workspace(
                api,
                undefined,
                [],
                [],
                [],
                [],
                [
                    change(
                        'missing_permissions',
                        'LINEAR_API_KEY',
                        `The Linear API key can't read the workspace (${e.message}). Check LINEAR_API_KEY: it must be an admin's personal API key.`,
                    ),
                ],
            )
        }
    }
 
    userByEmail(email: string) {
        return this.users.find((u) => norm(u.email) === norm(email))
    }
    teamsNamed(name: string) {
        return this.teams.filter((t) => norm(t.name) === norm(name))
    }
    teamNamed(name: string) {
        return this.teamsNamed(name)[0]
    }
    ambiguous(name: string) {
        return this.teamsNamed(name).length > 1
    }
    membershipOf(userId: string, teamId: string) {
        return this.memberships.find((m) => m.userId === userId && m.teamId === teamId)
    }
    membershipsOfUser(userId: string) {
        return this.memberships.filter((m) => m.userId === userId)
    }
    pendingInvite(email: string) {
        return this.invites.find((i) => norm(i.email) === norm(email) && isPending(i))
    }
    dropMembership(id: string) {
        const i = this.memberships.findIndex((m) => m.id === id)
        if (i >= 0) this.memberships.splice(i, 1)
    }
    dropInvite(id: string) {
        const i = this.invites.findIndex((inv) => inv.id === id)
        if (i >= 0) this.invites.splice(i, 1)
    }
}
 
// ============================================================
// Working out what should be where
// ============================================================
 
/** A member of the workspace who can be added to teams, or the change explaining why they can't be. */
type Reach = { user: LinearUser }
const isProblem = (r: Reach | NeededChange): r is NeededChange => 'kind' in r
 
function reachUser(w: Workspace, user: User): Reach | NeededChange {
    const ids = { userId: user.id }
    const found = w.userByEmail(user.email)
    if (!found) {
        return w.pendingInvite(user.email)
            ? change(
                  'user_invite_pending',
                  user.email,
                  `${user.email} was invited to Linear but hasn't accepted yet`,
                  ids,
              )
            : change('invite_user', user.email, `${user.email} isn't in the Linear workspace`, ids)
    }
    if (!found.active) {
        return change(
            'unsuspend_user',
            user.email,
            `${user.email}'s Linear account is suspended`,
            ids,
        )
    }
    return { user: found }
}
 
/** A change as a sync reports it: noticed, but it doesn't stop anything. */
const noted = (c: NeededChange): NeededChange => ({ ...c, blocking: false })
 
/** A reach failure seen by a sync: reported, but it doesn't stop anything. */
const drift = (problem: NeededChange, user: User): NeededChange[] =>
    hasEnded(user) ? [] : [{ ...problem, blocking: false }]
 
/** Names that collide in D1 or in Linear, so a team can't be told apart. Only `only`'s, if given. */
function identityChanges(w: Workspace, teams: Team[], only?: Team): NeededChange[] {
    const out: NeededChange[] = []
    const owners = new Map<string, string>()
    for (const team of teams) {
        const key = norm(team.name)
        const other = owners.get(key)
        if (other) {
            out.push(
                change(
                    'setup_conflict',
                    team.name,
                    `Teams "${other}" and "${team.name}" have the same name. Linear teams are matched by name, so rename one.`,
                ),
            )
        }
        owners.set(key, team.name)
        if (w.ambiguous(team.name)) {
            out.push(
                change(
                    'setup_conflict',
                    team.name,
                    `Multiple Linear teams are named "${team.name}". Rename or archive the duplicates.`,
                ),
            )
        }
    }
    return only ? out.filter((c) => norm(c.target) === norm(only.name)) : out
}
 
/** The Linear team for a D1 team, or the change that creates it. */
function teamEntityChanges(w: Workspace, team: Team): NeededChange[] {
    return w.teamNamed(team.name)
        ? []
        : [
              change('create_team', team.name, `Linear team "${team.name}" doesn't exist`, {
                  teamId: team.id,
              }),
          ]
}
 
const cannotSuspend = (user: Pick<User, 'id' | 'email'>) =>
    change(
        'cannot_suspend',
        user.email,
        `${user.email} has left but owns the workspace or the API key, so the bot won't suspend them`,
        { userId: user.id },
    )
 
const lastTeamChange = (team: Pick<Team, 'id' | 'name'>, user: Pick<User, 'id' | 'email'>) =>
    change(
        'last_team_membership',
        team.name,
        `${user.email} is in no other Linear team, and Linear won't let someone leave their last one. Add them to another team first, or suspend them.`,
        { teamId: team.id, userId: user.id },
    )
 
/** Account-level drift: invites, suspensions. */
function accessChanges(w: Workspace, user: User): NeededChange[] {
    const ids = { userId: user.id }
    const found = w.userByEmail(user.email)
 
    if (hasEnded(user)) {
        const out: NeededChange[] = []
        const invite = w.pendingInvite(user.email)
        if (invite) {
            out.push(
                change(
                    'cancel_invite',
                    invite.id,
                    `${user.email} has left but is still invited`,
                    ids,
                ),
            )
        }
        if (found?.active) {
            out.push(
                found.owner || found.isMe
                    ? noted(cannotSuspend(user))
                    : change(
                          'suspend_user',
                          user.email,
                          `${user.email} has left but their Linear account is active`,
                          ids,
                      ),
            )
        }
        return out
    }
 
    if (!wantsAccess(user)) return [] // applicants aren't managed yet
    const reach = reachUser(w, user)
    return isProblem(reach) ? drift(reach, user) : []
}
 
/** Which exec roles are Linear admins is set in linear-members.ts. Never takes admin away: that only happens in removeExec. */
function adminChanges(w: Workspace, user: User): NeededChange[] {
    const found = w.userByEmail(user.email)
    return wantsAccess(user) &&
        grantsAdmin(user.execRole) &&
        found?.active &&
        !found.admin &&
        !found.owner
        ? [
              change(
                  'promote_admin',
                  user.email,
                  `${user.email} is ${user.execRole}, which should be a Linear admin`,
                  { userId: user.id },
              ),
          ]
        : []
}
 
/** Team-level drift for `teams`: who should be in them and isn't, and who is and shouldn't be. */
function membershipChanges(
    w: Workspace,
    user: User,
    rows: TeamUser[],
    teams: Team[],
): NeededChange[] {
    const found = w.userByEmail(user.email)
    if (!wantsAccess(user) || !found?.active) return []
 
    const wanted = wantedTeamIds(user, rows)
    const out: NeededChange[] = []
    const removals: NeededChange[] = []
    for (const team of teams) {
        const linear = w.teamNamed(team.name)
        const member = linear && w.membershipOf(found.id, linear.id)
        const ids = { teamId: team.id, userId: user.id }
        if (wanted.has(team.id)) {
            if (!linear) out.push(...teamEntityChanges(w, team))
            if (!member) {
                out.push(
                    change(
                        'add_team_member',
                        team.name,
                        `${user.email} should be in "${team.name}"`,
                        ids,
                    ),
                )
            }
        } else if (member) {
            removals.push(
                change(
                    'remove_team_member',
                    team.name,
                    `${user.email} should not be in "${team.name}"`,
                    ids,
                ),
            )
        }
    }
 
    // Linear won't let someone leave their last team, so one removal can only be reported
    if (removals.length && w.membershipsOfUser(found.id).length - removals.length < 1) {
        const last = removals.pop()!
        out.push(noted(lastTeamChange({ id: last.teamId!, name: last.target }, user)))
    }
    return [...out, ...removals]
}
 
/** People in a team's Linear members that D1 doesn't know about. Needs a person: they may be admins or guests. */
function unknownMembers(w: Workspace, state: MembershipState, teams: Team[]): NeededChange[] {
    const known = new Set(state.users.map((u) => norm(u.email)))
    const out: NeededChange[] = []
    for (const team of teams) {
        const linear = w.teamNamed(team.name)
        if (!linear) continue
        for (const m of w.memberships.filter((m) => m.teamId === linear.id)) {
            const member = w.users.find((u) => u.id === m.userId)
            if (!member?.active || member.isMe || known.has(norm(member.email))) continue
            out.push(
                change(
                    'unknown_team_member',
                    member.email,
                    `${member.email} is in "${team.name}" on Linear but isn't a D1 user`,
                    { teamId: team.id },
                ),
            )
        }
    }
    return out
}
 
// ============================================================
// The service
// ============================================================
 
export class LinearService extends Service {
    readonly name = SERVICE
 
    private readonly api = new LinearApi(this.env)
    private snapshot?: Promise<MembershipState>
 
    private state() {
        return (this.snapshot ??= this.db.getState())
    }
 
    private async teams() {
        return (await this.state()).teams
    }
 
    // ---------- D1 reads (through this.db; this class never writes) ----------
 
    /** All of one user's assignments, across every team. */
    private async getRows(userId: string): Promise<TeamUser[]> {
        return (await this.state()).assignments.filter((a) => a.userId === userId)
    }
 
    // ---------- Users and teams ----------
 
    // Linear teams have no verticals or leads, so only the team matters here.
    async addUserToTeam(
        user: User,
        team: Team,
        _vertical: Vertical,
        _isLead: boolean,
    ): Promise<ServiceResult> {
        // Checks first. Nothing is changed until all of them pass (no partial configs).
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
 
        const reach = reachUser(w, user)
        const needed = [
            ...identityChanges(w, await this.teams(), team),
            ...teamEntityChanges(w, team),
            ...(isProblem(reach) ? [reach] : []),
        ]
        if (isBlocked(needed) || isProblem(reach)) return blocked(needed)
 
        const linear = w.teamNamed(team.name)!
        if (!w.membershipOf(reach.user.id, linear.id)) {
            await this.api.addMember(linear.id, reach.user.id)
        }
        return ok(needed)
    }
 
    async removeUserFromTeam(user: User, team: Team): Promise<ServiceResult> {
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
 
        const found = w.userByEmail(user.email)
        const linear = w.teamNamed(team.name)
        const membership = found && linear && w.membershipOf(found.id, linear.id)
        if (!found || !linear || !membership) return ok() // not in it, so nothing to remove
 
        if (w.membershipsOfUser(found.id).length <= 1) return blocked([lastTeamChange(team, user)])
        await this.api.removeMember(membership.id)
        return ok()
    }
 
    // ---------- Onboarding / deactivation ----------
 
    // Only the email is used here. The rest of the user is for other services.
    async onboardUser(user: User): Promise<ServiceResult> {
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
 
        const found = w.userByEmail(user.email)
        if (found) {
            if (!found.active) await this.api.unsuspendUser(found.id) // coming back
            return ok()
        }
        if (!w.pendingInvite(user.email)) await this.api.invite(norm(user.email))
        return ok()
    }
 
    async deactivateUser(user: User): Promise<ServiceResult> {
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
 
        // Checks first: if their access can't be removed, nothing is changed
        const found = w.userByEmail(user.email)
        if (found?.active && (found.owner || found.isMe)) return blocked([cannotSuspend(user)])
 
        const invite = w.pendingInvite(user.email)
        if (invite) await this.api.cancelInvite(invite.id)
 
        // Suspending takes away all access, and keeps their history. Their team memberships stay put.
        if (found?.active) await this.api.suspendUser(found.id)
        return ok()
    }
 
    async updateUser(before: User, after: User): Promise<ServiceResult> {
        // Linear's API can't change someone's email, so the new email is a new account
        if (norm(before.email) === norm(after.email)) return ok() // nothing Linear cares about changed
 
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
        const old = w.userByEmail(before.email)
        if (!old) return ok() // no old account to move from; syncUser will report what's missing
 
        const next = reachUser(w, after)
        if (isProblem(next)) return blocked([next]) // nothing changed
        // They may have changed it in Linear themselves, which makes both emails the same account
        if (next.user.id === old.id) return ok()
 
        for (const m of w.membershipsOfUser(old.id)) {
            if (!w.membershipOf(next.user.id, m.teamId))
                await this.api.addMember(m.teamId, next.user.id)
        }
        if (old.active && !old.owner && !old.isMe) await this.api.suspendUser(old.id)
        return ok()
    }
 
    // ---------- Exec ----------
    // Only exec roles listed in ADMIN_EXEC_ROLES (linear-members.ts) do anything here.
 
    async makeExec(
        user: User,
        execRole: ExecRole,
        previousRole?: ExecRole,
    ): Promise<ServiceResult> {
        // Moving to a role that isn't an admin one takes away the admin the old role gave
        if (!grantsAdmin(execRole)) {
            return grantsAdmin(previousRole) ? this.demote(user) : ok()
        }
 
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
        const reach = reachUser(w, user)
        if (isProblem(reach)) return blocked([reach])
 
        if (!reach.user.admin && !reach.user.owner)
            await this.api.changeRole(reach.user.id, 'admin')
        return ok()
    }
 
    /** They're no longer exec at all: take away the admin the role gave. */
    async removeExec(user: User, execRole: ExecRole): Promise<ServiceResult> {
        return grantsAdmin(execRole) ? this.demote(user) : ok()
    }
 
    /** Back to a regular member. Owners stay owners, and so does the account the API key belongs to. */
    private async demote(user: User): Promise<ServiceResult> {
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
        const found = w.userByEmail(user.email)
        if (!found?.active || !found.admin || found.owner || found.isMe) return ok()
 
        await this.api.changeRole(found.id, 'user')
        return ok()
    }
 
    // ---------- Teams ----------
 
    async createTeam(team: Team): Promise<ServiceResult> {
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
        const conflicts = identityChanges(w, await this.teams(), team)
        if (conflicts.length) return blocked(conflicts)
 
        if (!w.teamNamed(team.name)) await this.api.createTeam(team.name)
        return ok()
    }
 
    /** Never deletes for you: the Linear team has its issues in it. Returns the change to approve. */
    async deleteTeam(team: Team): Promise<ServiceResult> {
        const w = await Workspace.load(this.api)
        if (w.problems.length) return blocked(w.problems)
 
        const linear = w.teamNamed(team.name)
        if (!linear) return ok()
        return ok([
            change(
                'delete_team',
                linear.id,
                `Optional: archive Linear team "${linear.name}", since its D1 team was deleted. Linear deletes archived teams and their issues for good after 30 days. Only do this if you're sure.`,
                { teamId: team.id },
            ),
        ])
    }
 
    // ---------- Syncs: report only, change nothing ----------
 
    /** The team, and whether each user who should (or shouldn't) be in it is. */
    async syncTeam(team: Team): Promise<ServiceResult> {
        const w = await Workspace.load(this.api)
        if (w.problems.length) return ok(w.problems)
 
        const state = await this.state()
        const rowsByUser = groupRows(state.assignments)
        const onTeam = new Set(
            state.assignments.filter((a) => a.teamId === team.id).map((a) => a.userId),
        )
 
        const changes = [...identityChanges(w, state.teams, team), ...teamEntityChanges(w, team)]
        for (const user of state.users) {
            if (onTeam.has(user.id)) changes.push(...accessChanges(w, user))
            changes.push(...membershipChanges(w, user, rowsByUser.get(user.id) ?? [], [team]))
        }
        changes.push(...unknownMembers(w, state, [team]))
        return ok(changes)
    }
 
    /** One user's account and teams. */
    async syncUser(user: User): Promise<ServiceResult> {
        const w = await Workspace.load(this.api)
        if (w.problems.length) return ok(w.problems)
 
        const [rows, teams] = await Promise.all([this.getRows(user.id), this.teams()])
        return ok(this.userChanges(w, user, rows, teams))
    }
 
    /** Every team, every D1 user, and who is in Linear teams that D1 doesn't know about. */
    async syncService(): Promise<ServiceResult> {
        return this.audit(await Workspace.load(this.api))
    }
 
    private async audit(w: Workspace): Promise<ServiceResult> {
        if (w.problems.length) return ok(w.problems)
 
        const state = await this.state()
        const rowsByUser = groupRows(state.assignments)
 
        const changes = identityChanges(w, state.teams)
        for (const team of state.teams) changes.push(...teamEntityChanges(w, team))
        for (const user of state.users) {
            changes.push(...this.userChanges(w, user, rowsByUser.get(user.id) ?? [], state.teams))
        }
        changes.push(...unknownMembers(w, state, state.teams))
        return ok(changes)
    }
 
    private userChanges(w: Workspace, user: User, rows: TeamUser[], teams: Team[]): NeededChange[] {
        return [
            ...accessChanges(w, user),
            ...adminChanges(w, user),
            ...membershipChanges(w, user, rows, teams),
        ]
    }
 
    // ---------- Telling index.ts about setup problems and fix order ----------
 
    /** A rejected or forbidden API key is a setup problem, but only if nothing was written yet in this RPC. */
    override setupChange(error: unknown): NeededChange | undefined {
        if (this.api.wrote || !(error instanceof ServiceError)) return undefined
        if (!['LINEAR_UNAUTHORIZED', 'LINEAR_FORBIDDEN'].includes(error.code)) return undefined
        return change(
            'missing_permissions',
            'LINEAR_API_KEY',
            `The Linear API key was refused (${error.message}). Check LINEAR_API_KEY: it must be an admin's personal API key.`,
        )
    }
 
    /** Teams before the memberships that need them, and so on (see fixOrder). Other services' changes stay where they were. */
    override orderFixes(changes: NeededChange[]): NeededChange[] {
        const rank = (c: NeededChange) => fixOrder.indexOf(c.kind as Kind)
        const ours = changes.filter((c) => c.service === SERVICE).sort((a, b) => rank(a) - rank(b))
        let next = 0
        return changes.map((c) => (c.service === SERVICE ? ours[next++] : c))
    }
 
    // ---------- Fixing ----------
 
    /**
     * Makes the changes this service reported that it can make, in a safe order (teams, then
     * accounts, then memberships, then deletions). Checks every change against the current D1 and
     * Linear first and changes nothing if any needs a person. At most FIX_LIMIT per call; the rest come
     * back in `changes` to resubmit. Re-running is safe: everything here is idempotent.
     */
    async autoFix(changes: NeededChange[]): Promise<FixServiceResult> {
        const rejected: NeededChange[] = []
        const queue: NeededChange[] = []
        for (const c of changes) {
            const info = infoOf(c.kind)
            if (c.service === SERVICE && info && !('manual' in info) && c.fixable) queue.push(c)
            else rejected.push(c) // needs a person, or isn't ours / a kind we know
        }
        if (!queue.length) return { changes: [], failed: false, failedChanges: [], rejected }
 
        queue.sort((a, b) => fixOrder.indexOf(a.kind as Kind) - fixOrder.indexOf(b.kind as Kind))
        const w = await Workspace.load(this.api)
        if (w.problems.length) {
            return {
                changes: w.problems,
                failed: true,
                failedChanges: [],
                rejected: [...rejected, ...queue],
            }
        }
 
        // Validate against current D1 and Linear before any writes
        const audit = await this.audit(w)
        const manual = audit.changes.filter((c) => c.blocking && !c.fixable)
        if (manual.length) {
            return {
                changes: manual,
                failed: true,
                failedChanges: [],
                rejected: [...rejected, ...queue],
            }
        }
 
        const same = (a: NeededChange, b: NeededChange) =>
            a.kind === b.kind &&
            norm(a.target) === norm(b.target) &&
            (['create_team', 'invite_user', 'cancel_invite'].includes(a.kind) ||
                (a.userId === b.userId && a.teamId === b.teamId))
        const selected: NeededChange[] = []
        const failedChanges: FailedChange[] = []
        for (const c of queue) {
            // Only a person approves deleting a team, so an audit never reports it
            if (c.kind === 'delete_team') {
                selected.push(c)
                continue
            }
            const fresh = audit.changes.find((n) => n.fixable && same(c, n))
            if (!fresh || selected.some((n) => same(n, fresh))) {
                failedChanges.push({
                    change: c,
                    error: new Error(`Stale or duplicate Linear change: ${c.kind} ${c.target}`),
                })
            } else selected.push(fresh)
        }
        const batch = selected.slice(0, FIX_LIMIT)
        const deferred = selected.slice(FIX_LIMIT)
 
        // Dependencies may be created by this batch, but must not be discovered missing mid-write.
        const gate: NeededChange[] = []
        for (const c of batch) {
            const willCreate = batch.some(
                (n) => n.kind === 'create_team' && norm(n.target) === norm(c.target),
            )
            if (c.kind === 'add_team_member' && !w.teamNamed(c.target) && !willCreate) {
                gate.push(
                    change('create_team', c.target, 'Select the missing team creation first', {
                        teamId: c.teamId,
                    }),
                )
            }
        }
        if (gate.length) {
            return {
                changes: dedupe(gate),
                failed: true,
                failedChanges,
                rejected: [...rejected, ...batch],
            }
        }
 
        for (const c of batch) {
            try {
                await this.fix(c, w)
            } catch (e) {
                failedChanges.push({
                    change: c,
                    error: e instanceof Error ? e : new Error(String(e)),
                })
            }
        }
        return { changes: deferred, failed: failedChanges.length > 0, failedChanges, rejected }
    }
 
    /** The Linear user for the D1 user a change is about, if they're in the workspace. */
    private async linearUserOf(w: Workspace, c: NeededChange): Promise<LinearUser | undefined> {
        if (!c.userId) throw new Error(`Change ${c.kind} "${c.target}" has no userId`)
        const user = await this.db.getUser(c.userId) // throws RecordNotFoundError if they're gone
        return w.userByEmail(user.email)
    }
 
    private async fix(c: NeededChange, w: Workspace): Promise<void> {
        switch (c.kind as Kind) {
            case 'create_team':
                if (!w.teamNamed(c.target)) w.teams.push(await this.api.createTeam(c.target))
                return
 
            case 'delete_team': {
                // The target is Linear's team id, so an old approval can't hit a replacement team
                const linear = w.teams.find((t) => t.id === c.target)
                if (!linear) return
                if ((await this.teams()).some((t) => norm(t.name) === norm(linear.name))) {
                    throw new Error('Team now exists in D1; approval is stale')
                }
                await this.api.deleteTeam(linear.id)
                return
            }
 
            case 'invite_user':
                if (!w.userByEmail(c.target) && !w.pendingInvite(c.target)) {
                    w.invites.push(await this.api.invite(norm(c.target)))
                }
                return
 
            case 'unsuspend_user': {
                const found = w.userByEmail(c.target)
                if (found && !found.active) {
                    await this.api.unsuspendUser(found.id)
                    found.active = true
                }
                return
            }
 
            case 'add_team_member': {
                const found = await this.linearUserOf(w, c)
                if (!found) throw notInWorkspace(c.target)
                const linear = w.teamNamed(c.target)
                if (!linear) throw teamMissing(c.target)
                if (!found.active) {
                    throw new ServiceError(
                        SERVICE,
                        'USER_SUSPENDED',
                        false,
                        `${found.email} is suspended`,
                    )
                }
                if (!w.membershipOf(found.id, linear.id)) {
                    w.memberships.push(await this.api.addMember(linear.id, found.id))
                }
                return
            }
 
            case 'remove_team_member': {
                const found = await this.linearUserOf(w, c)
                const linear = w.teamNamed(c.target)
                const membership = found && linear && w.membershipOf(found.id, linear.id)
                if (!found || !membership) return // already gone
                if (w.membershipsOfUser(found.id).length <= 1) {
                    throw new ServiceError(
                        SERVICE,
                        'LAST_TEAM',
                        false,
                        `${found.email} is in no other Linear team, and Linear won't let someone leave their last one`,
                    )
                }
                await this.api.removeMember(membership.id)
                w.dropMembership(membership.id)
                return
            }
 
            case 'promote_admin': {
                const found = w.userByEmail(c.target)
                if (found?.active && !found.admin && !found.owner) {
                    await this.api.changeRole(found.id, 'admin')
                    found.admin = true
                }
                return
            }
 
            case 'cancel_invite': {
                // The target is the invite's id
                const invite = w.invites.find((i) => i.id === c.target)
                if (!invite) return
                await this.api.cancelInvite(invite.id)
                w.dropInvite(invite.id)
                return
            }
 
            case 'suspend_user': {
                const found = w.userByEmail(c.target)
                if (found?.active && !found.owner && !found.isMe) {
                    await this.api.suspendUser(found.id)
                    found.active = false
                }
                return
            }
 
            default:
                throw new Error(`Unsupported change kind "${c.kind}"`)
        }
    }
}
 