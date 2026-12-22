import type { MembershipState, Team, TeamUser, User } from '../db/access'
import { Service, ServiceError } from '../service'
import type { FailedChange, FixServiceResult, NeededChange, ServiceResult } from '../service'
import { LinearApi, SERVICE } from './linear-api'
import type { LinearInvite, LinearMembership, LinearTeam, LinearUser } from './linear-api'

// Who gets which access, from users.status. ASSUMPTION: adjust to match how statuses are used.
//   'active'            -> should be in the workspace, and in their teams
//   'inactive' / 'alum' -> should be suspended
//   anything else       -> left alone
export const hasEnded = ({ status }: Pick<User, 'status'>) =>
    status === 'inactive' || status === 'alum'
export const wantsAccess = ({ status }: Pick<User, 'status'>) => status === 'active'

// A D1 team is the Linear team with the same name (case-insensitive), and a D1 user is the Linear
// user with the same email, so D1 doesn't have to store Linear ids. Linear teams have no verticals.
// Everyone is a member of the home team (LINEAR_HOME_TEAM) and their D1 teams.
// Execs are workspace admins.

// `manual` changes need a person; `blocking` ones are things an action can't run without.
// Declaration order is the order autoFix makes changes in: prerequisites first, deletions last.
type KindInfo = { blocking?: true; manual?: true }
const kinds = {
    create_team: { blocking: true },
    invite_user: { blocking: true },
    unsuspend_user: { blocking: true },
    add_team_member: {},
    remove_team_member: {},
    promote_admin: {},
    demote_admin: {},
    cancel_invite: {},
    suspend_user: {},
    archive_team: {},
    team_plan_limit: { blocking: true, manual: true },
    member_roles_unavailable: { blocking: true, manual: true },
    home_team_not_configured: { blocking: true, manual: true },
    protected_admin: { manual: true },
    missing_permissions: { blocking: true, manual: true },
    setup_conflict: { blocking: true, manual: true },
    user_invite_pending: { blocking: true, manual: true },
    cannot_suspend: { blocking: true, manual: true }, // blocks an action; a sync reports it as drift
    last_team_membership: { blocking: true, manual: true }, // blocks an action; a sync reports it as drift
    unknown_team_member: { manual: true },
} satisfies Record<string, KindInfo>
const ORDER = Object.keys(kinds)
const infoOf = (kind: string): KindInfo | undefined =>
    Object.hasOwn(kinds, kind) ? (kinds as Record<string, KindInfo>)[kind] : undefined

const setupCodes = ['LINEAR_UNAUTHORIZED', 'LINEAR_FORBIDDEN']
const lc = (value: string) => value.toLowerCase()

function change(
    kind: keyof typeof kinds,
    target: string,
    reason: string,
    ids: { teamId?: string; userId?: string } = {},
): NeededChange {
    const info: KindInfo = kinds[kind]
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

/** A change as a sync reports it: noticed, but it doesn't stop anything. */
const noted = (c: NeededChange): NeededChange => ({ ...c, blocking: false })

/** What an action returns. `failed` means it didn't run, so nothing was changed. */
function done(changes: NeededChange[] = [], failed = false): ServiceResult {
    const seen = new Set<string>()
    return {
        failed,
        changes: changes.filter((c) => {
            const key = [c.kind, lc(c.target), c.userId, c.teamId].join('|')
            return !seen.has(key) && !!seen.add(key)
        }),
    }
}

/** A Linear team to check or fill: a D1 team (it has an id), or the home team every user is in. */
type Spec = { name: string; id?: string }

/** The workspace as it is right now, loaded fresh by every operation. Fixes update it as they go. */
class Workspace {
    private constructor(
        readonly home: Spec,
        readonly plan: string,
        public users: LinearUser[],
        public teams: LinearTeam[],
        public memberships: LinearMembership[],
        public invites: LinearInvite[],
    ) {}

    /** Throws LINEAR_UNAUTHORIZED / LINEAR_FORBIDDEN (see setupChange) unless the key is an admin's. */
    static async load(api: LinearApi, home: string | undefined) {
        const name = home?.trim()
        if (!name) {
            throw new ServiceError(
                SERVICE,
                'LINEAR_HOME_TEAM',
                false,
                'LINEAR_HOME_TEAM is not set',
            )
        }
        const [viewer, users, teams, memberships, invites] = await Promise.all([
            api.viewer(),
            api.users(),
            api.teams(),
            api.memberships(),
            api.invites(),
        ])
        if (!viewer.admin && !viewer.owner) {
            throw new ServiceError(
                SERVICE,
                'LINEAR_FORBIDDEN',
                false,
                `${viewer.email} isn't a Linear workspace admin`,
            )
        }
        const plan = viewer.organization.subscription?.type.toLowerCase() ?? 'free'
        return new Workspace({ name }, plan, users, teams, memberships, invites)
    }

    teamCapacityChange(creating: number): NeededChange[] {
        const limit = this.plan === 'free' ? 2 : /^basic(?:_|$)/.test(this.plan) ? 5 : Infinity
        const active = this.teams.filter((team) => !team.retiredAt).length
        if (!creating || active + creating <= limit) return []
        return [
            change(
                'team_plan_limit',
                this.plan,
                `Linear allows ${limit} active teams on this plan. There are ${active} active teams and ${creating} to create. Upgrade the workspace or free team slots first.`,
            ),
        ]
    }

    userByEmail(email: string) {
        return this.users.find((u) => lc(u.email) === lc(email))
    }
    teamsNamed(name: string) {
        return this.teams.filter((t) => lc(t.name) === lc(name))
    }
    teamNamed(name: string) {
        return this.teamsNamed(name)[0]
    }
    membershipOf(userId: string, teamId: string) {
        return this.memberships.find((m) => m.userId === userId && m.teamId === teamId)
    }
    membershipsOfUser(userId: string) {
        return this.memberships.filter((m) => m.userId === userId)
    }
    /** An invite nobody has accepted yet and that hasn't expired. */
    pendingInvite(email: string) {
        return this.invites.find(
            (i) =>
                lc(i.email) === lc(email) &&
                !i.acceptedAt &&
                (!i.expiresAt || Date.parse(i.expiresAt) > Date.now()),
        )
    }
}

const memberRolesUnavailable = () =>
    change(
        'member_roles_unavailable',
        'Free plan',
        'Linear Free makes all workspace members admins. Use a paid plan to invite regular members or restrict admin access to execs.',
    )

/** A workspace member who can be added to teams, or the change explaining why they can't be. */
function reachUser(w: Workspace, user: User): LinearUser | NeededChange {
    const ids = { userId: user.id }
    const found = w.userByEmail(user.email)
    if (found?.active) return found
    if (found) {
        return change(
            'unsuspend_user',
            user.email,
            `${user.email}'s Linear account is suspended`,
            ids,
        )
    }
    return w.pendingInvite(user.email)
        ? change(
              'user_invite_pending',
              user.email,
              `${user.email} was invited to Linear but hasn't accepted yet`,
              ids,
          )
        : change('invite_user', user.email, `${user.email} isn't in the Linear workspace`, ids)
}

/** Names that collide in D1 or in Linear, so a team can't be told apart. Only `only`'s and the home team's, if given. */
function identityChanges(w: Workspace, teams: Team[], only?: Spec): NeededChange[] {
    const out: NeededChange[] = []
    const owners = new Map<string, string>()
    for (const { name } of [w.home, ...teams]) {
        const other = owners.get(lc(name))
        owners.set(lc(name), name)
        if (other) {
            out.push(
                change(
                    'setup_conflict',
                    name,
                    `Teams "${other}" and "${name}" have the same name. Linear teams are matched by name, so rename one.`,
                ),
            )
        }
        if (w.teamsNamed(name).length > 1) {
            out.push(
                change(
                    'setup_conflict',
                    name,
                    `Multiple Linear teams are named "${name}". Rename or archive the duplicates.`,
                ),
            )
        }
    }
    return only
        ? out.filter((c) => [only.name, w.home.name].some((name) => lc(name) === lc(c.target)))
        : out
}

const entityChanges = (w: Workspace, team: Spec): NeededChange[] =>
    w.teamNamed(team.name)
        ? []
        : [
              change('create_team', team.name, `Linear team "${team.name}" doesn't exist`, {
                  teamId: team.id,
              }),
          ]

/** What must be fixed before `user` can be put in `team` (and the home team): names, teams, their account. */
function required(w: Workspace, teams: Team[], team: Spec, user?: User): NeededChange[] {
    const reach = user && reachUser(w, user)
    return [
        ...identityChanges(w, teams, team),
        ...[w.home, team].flatMap((spec) => entityChanges(w, spec)),
        ...(reach && 'kind' in reach ? [reach] : []),
    ]
}

const cannotSuspend = (user: User) =>
    change(
        'cannot_suspend',
        user.email,
        `${user.email} has left but owns the workspace or the API key, so the bot won't suspend them`,
        { userId: user.id },
    )

const lastTeamChange = (team: Spec, user: User) =>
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
        const invite = w.pendingInvite(user.email)
        return [
            ...(invite
                ? [
                      change(
                          'cancel_invite',
                          invite.id,
                          `${user.email} has left but is still invited`,
                          ids,
                      ),
                  ]
                : []),
            ...(found?.active
                ? [
                      found.owner || found.isMe
                          ? noted(cannotSuspend(user))
                          : change(
                                'suspend_user',
                                user.email,
                                `${user.email} has left but their Linear account is active`,
                                ids,
                            ),
                  ]
                : []),
        ]
    }

    if (!wantsAccess(user)) return [] // applicants aren't managed yet
    const reach = reachUser(w, user)
    return 'kind' in reach ? [noted(reach)] : []
}

/** Reconcile workspace admin access for active LHD members. Workspace owners have a separate role. */
function adminChanges(w: Workspace, user: User): NeededChange[] {
    const found = w.userByEmail(user.email)
    if (!wantsAccess(user) || !found?.active || found.owner) return []
    const wanted = !!user.execRole
    if (found.admin === wanted) return []
    if (w.plan === 'free') return [noted(memberRolesUnavailable())]
    return [
        change(
            wanted ? 'promote_admin' : found.isMe ? 'protected_admin' : 'demote_admin',
            user.email,
            !wanted && found.isMe
                ? `${user.email} is no longer an exec; move LINEAR_API_KEY to another admin before demoting this account`
                : `${user.email} should ${wanted ? '' : 'not '}be a Linear workspace admin`,
            { userId: user.id },
        ),
    ]
}

/** Team-level drift for `teams`: missing and extra memberships. */
function membershipChanges(
    w: Workspace,
    user: User,
    assignments: TeamUser[],
    teams: Spec[],
): NeededChange[] {
    const found = w.userByEmail(user.email)
    if (!wantsAccess(user) || !found?.active) return []

    const out: NeededChange[] = []
    const removals: NeededChange[] = []
    for (const team of teams) {
        const linear = w.teamNamed(team.name)
        const member = linear && w.membershipOf(found.id, linear.id)
        const ids = { teamId: team.id, userId: user.id }
        // The home team has no id: everyone is in it
        if (!team.id || assignments.some((a) => a.userId === user.id && a.teamId === team.id)) {
            out.push(...entityChanges(w, team))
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
    const adds = out.filter((c) => c.kind === 'add_team_member').length
    if (removals.length && w.membershipsOfUser(found.id).length + adds - removals.length < 1) {
        const last = removals.pop()!
        out.push(noted(lastTeamChange({ name: last.target, id: last.teamId }, user)))
    }
    return [...out, ...removals]
}

/** People in the teams' Linear members that D1 doesn't know about. Needs a person: they may be admins or guests. */
function unknownMembers(w: Workspace, users: User[], teams: Spec[]): NeededChange[] {
    const known = new Set(users.map((u) => lc(u.email)))
    return teams.flatMap((team) => {
        const linear = w.teamNamed(team.name)
        return w.memberships
            .filter((m) => m.teamId === linear?.id)
            .flatMap((m) => {
                const member = w.users.find((u) => u.id === m.userId)
                return !member?.active || member.isMe || known.has(lc(member.email))
                    ? []
                    : [
                          change(
                              'unknown_team_member',
                              member.email,
                              `${member.email} is in "${team.name}" on Linear but isn't a D1 user`,
                              { teamId: team.id },
                          ),
                      ]
            })
    })
}

/** Everything that differs for one user: account, admin role and team memberships. */
const userChanges = (w: Workspace, user: User, assignments: TeamUser[], teams: Spec[]) => [
    ...accessChanges(w, user),
    ...adminChanges(w, user),
    ...membershipChanges(w, user, assignments, teams),
]

export class LinearService extends Service {
    readonly name = SERVICE

    private readonly api = new LinearApi(this.env)
    private snapshot?: Promise<MembershipState>

    private load() {
        return Workspace.load(this.api, this.env.LINEAR_HOME_TEAM)
    }

    private state() {
        return (this.snapshot ??= this.db.getState())
    }

    // Actions. Each checks everything it needs first and changes nothing if anything is missing.

    async addUserToTeam(user: User, team: Team): Promise<ServiceResult> {
        const w = await this.load()
        const { teams } = await this.state()
        const needed = required(w, teams, team, user)
        if (needed.length) return done(needed, true)

        await this.join(w, user, w.home)
        await this.join(w, user, team)
        return done()
    }

    async removeUserFromTeam(user: User, team: Team): Promise<ServiceResult> {
        const w = await this.load()
        const found = w.userByEmail(user.email)
        const linear = w.teamNamed(team.name)
        const membership = found && linear && w.membershipOf(found.id, linear.id)
        if (!membership) return done() // not in it, so nothing to remove

        if (w.membershipsOfUser(found.id).length <= 1)
            return done([lastTeamChange(team, user)], true)
        await this.api.removeMember(membership.id)
        return done()
    }

    /** Invites them into the home team; someone already in the workspace is just put in it. */
    async onboardUser(user: User): Promise<ServiceResult> {
        const w = await this.load()
        const needed = required(w, (await this.state()).teams, w.home)
        const found = w.userByEmail(user.email)
        const invite = !found && !w.pendingInvite(user.email)
        if (invite && w.plan === 'free') needed.push(memberRolesUnavailable())
        if (needed.length) return done(needed, true)

        if (invite) await this.api.invite(lc(user.email), [w.teamNamed(w.home.name).id])
        if (found) {
            if (!found.active) await this.api.unsuspendUser(found.id) // coming back
            await this.join(w, user, w.home)
        }
        return done()
    }

    /** Suspending takes away all access and keeps their history, so their team memberships stay put. */
    async deactivateUser(user: User): Promise<ServiceResult> {
        const w = await this.load()
        const found = w.userByEmail(user.email)
        if (found?.active && (found.owner || found.isMe)) return done([cannotSuspend(user)], true)

        const invite = w.pendingInvite(user.email)
        if (invite) await this.api.cancelInvite(invite.id)
        if (found?.active) await this.api.suspendUser(found.id)
        return done()
    }

    /** Linear's API can't change someone's email, so a new email is a new account to move teams to. */
    async updateUser(before: User, after: User): Promise<ServiceResult> {
        if (lc(before.email) === lc(after.email)) return done()

        const w = await this.load()
        const old = w.userByEmail(before.email)
        if (!old) return done() // no old account to move from; syncUser will report what's missing

        const next = reachUser(w, after)
        if ('kind' in next) return done([next], true)
        if (next.id === old.id) return done() // they changed it in Linear themselves

        for (const m of w.membershipsOfUser(old.id)) {
            if (!w.membershipOf(next.id, m.teamId)) await this.api.addMember(m.teamId, next.id)
        }
        if (old.active && !old.owner && !old.isMe) await this.api.suspendUser(old.id)
        return done()
    }

    /** Execs are workspace admins, which also makes them owners of every team. */
    async makeExec(user: User): Promise<ServiceResult> {
        const reach = reachUser(await this.load(), user)
        if ('kind' in reach) return done([reach], true)

        if (!reach.admin && !reach.owner) await this.api.changeRole(reach.id, 'admin')
        return done()
    }

    /** Back to a regular member. Owners stay owners, and so does the account the API key belongs to. */
    async removeExec(user: User): Promise<ServiceResult> {
        const w = await this.load()
        const found = w.userByEmail(user.email)
        if (found?.active && found.admin && !found.owner && !found.isMe) {
            if (w.plan === 'free') return done([memberRolesUnavailable()], true)
            await this.api.changeRole(found.id, 'user')
        }
        return done()
    }

    /** Add the user to an existing team if they aren't already a member. */
    private async join(w: Workspace, user: User, team: Spec): Promise<void> {
        const found = w.userByEmail(user.email)!
        const linear = w.teamNamed(team.name)
        if (!w.membershipOf(found.id, linear.id)) await this.api.addMember(linear.id, found.id)
    }

    async createTeam(team: Team): Promise<ServiceResult> {
        const w = await this.load()
        const missing = !w.teamNamed(team.name)
        const needed = [
            ...identityChanges(w, (await this.state()).teams, team),
            ...w.teamCapacityChange(Number(missing)),
        ]
        if (needed.length) return done(needed, true)
        if (missing) await this.api.createTeam(team.name)
        return done()
    }

    /** Linear archives the team and schedules permanent deletion after 30 days. */
    async deleteTeam(team: Team): Promise<ServiceResult> {
        const w = await this.load()
        const [linear, duplicate] = w.teamsNamed(team.name)
        if (!linear) return done()
        const { teams } = await this.state()
        if (duplicate || [w.home, ...teams].some(({ name }) => lc(name) === lc(team.name))) {
            return done(
                [
                    change(
                        'setup_conflict',
                        team.name,
                        `Cannot safely archive "${team.name}": the Linear team name is ambiguous or still in use`,
                    ),
                ],
                true,
            )
        }
        await this.api.deleteTeam(linear.id)
        return done()
    }

    // Syncs report only; they change nothing.

    /** The team, and whether each user who should (or shouldn't) be in it is. */
    async syncTeam(team: Team): Promise<ServiceResult> {
        return this.audit(await this.load(), team)
    }

    async syncUser(user: User): Promise<ServiceResult> {
        const w = await this.load()
        const { teams, assignments } = await this.state()
        return done(userChanges(w, user, assignments, [w.home, ...teams]))
    }

    /** Every team, every D1 user, and who is in Linear teams that D1 doesn't know about. */
    async syncService(): Promise<ServiceResult> {
        return this.audit(await this.load())
    }

    /** All drift, or only what concerns `only` (its entity, its members' accounts, everyone's membership in it). */
    private async audit(w: Workspace, only?: Team): Promise<ServiceResult> {
        const { users, teams: all, assignments } = await this.state()
        const teams = only ? [only] : all
        const everyone = [w.home, ...teams]
        const changes = [
            ...identityChanges(w, all, only),
            ...everyone.flatMap((team) => entityChanges(w, team)),
            ...unknownMembers(w, users, only ? teams : everyone),
            ...w
                .teamCapacityChange(everyone.filter(({ name }) => !w.teamNamed(name)).length)
                .map(noted),
        ]
        if (!only) {
            const managed = new Set(everyone.map(({ name }) => lc(name)))
            for (const team of w.teams) {
                if (team.retiredAt || managed.has(lc(team.name))) continue
                changes.push(
                    change(
                        'archive_team',
                        team.id,
                        `Archive "${team.name}" (${team.key}): it is not a D1 team or the Linear home team. Linear permanently deletes the team and its issues after 30 days.`,
                    ),
                )
            }
        }
        for (const user of users) {
            const inScope =
                !only || assignments.some((a) => a.userId === user.id && a.teamId === only.id)
            changes.push(
                ...(inScope
                    ? userChanges(w, user, assignments, everyone)
                    : membershipChanges(w, user, assignments, teams)),
            )
        }
        if (w.plan === 'free' && changes.some(({ kind }) => kind === 'invite_user')) {
            changes.push(noted(memberRolesUnavailable()))
        }
        return done(changes)
    }

    // Telling index.ts about setup problems and fix order

    /** A rejected or forbidden API key is a setup problem, but only if nothing was written yet in this RPC. */
    override setupChange(error: unknown): NeededChange | undefined {
        if (this.api.wrote || !(error instanceof ServiceError)) return undefined
        if (error.code === 'LINEAR_HOME_TEAM') {
            return change(
                'home_team_not_configured',
                'LINEAR_HOME_TEAM',
                'Set LINEAR_HOME_TEAM to the name of the Linear home team',
            )
        }
        if (!setupCodes.includes(error.code)) return undefined
        return change(
            'missing_permissions',
            'LINEAR_API_KEY',
            `The Linear API key was refused (${error.message}). LINEAR_API_KEY must be an admin's personal API key (Settings > Account > Security & access).`,
        )
    }

    /** Teams before the memberships that need them, and so on (see kinds). Other services' changes stay where they were. */
    override orderFixes(changes: NeededChange[]): NeededChange[] {
        const rank = (c: NeededChange) => ORDER.indexOf(c.kind)
        const ours = changes.filter((c) => c.service === SERVICE).sort((a, b) => rank(a) - rank(b))
        return changes.map((c) => (c.service === SERVICE ? ours.shift()! : c))
    }

    /**
     * Makes the changes this service reported that it can make. Checks every one against the
     * current D1 and Linear first and changes nothing if the workspace has a problem only a person
     * can fix, or a change needs a team that nobody selected to create. Stale and duplicate
     * selections fail on their own. Re-running is safe: everything here is idempotent.
     */
    async autoFix(changes: NeededChange[]): Promise<FixServiceResult> {
        const failedChanges: FailedChange[] = []
        const rejected = changes.filter((c) => {
            const info = infoOf(c.kind)
            return c.service !== SERVICE || !info || info.manual
        })
        const queue = this.orderFixes(changes.filter((c) => !rejected.includes(c)))
        const finish = (blockers: NeededChange[], skipped: NeededChange[]): FixServiceResult => ({
            ...done(blockers, blockers.length > 0 || failedChanges.length > 0),
            failedChanges,
            rejected: [...rejected, ...skipped],
        })
        if (!queue.length) return finish([], [])

        const w = await this.load()
        const { changes: current } = await this.audit(w)
        const manual = current.filter((c) => c.blocking && !c.fixable)
        if (manual.length) return finish(manual, queue)

        const same = (a: NeededChange, b: NeededChange) =>
            lc(a.target) === lc(b.target) && a.userId === b.userId && a.teamId === b.teamId
        const batch: NeededChange[] = []
        const needed: NeededChange[] = []
        for (const c of queue) {
            const fresh = current.find((n) => n.fixable && c.kind === n.kind && same(c, n))
            const lastTeam =
                c.kind === 'remove_team_member' &&
                current.find((n) => n.kind === 'last_team_membership' && same(c, n))
            if (lastTeam) {
                needed.push({ ...lastTeam, blocking: true })
            } else if (fresh && !batch.some((n) => n.kind === fresh.kind && same(n, fresh))) {
                batch.push(fresh)
            } else {
                const error = new Error(`Stale or duplicate Linear change: ${c.kind} ${c.target}`)
                failedChanges.push({ change: c, error })
            }
        }

        const creating = new Set(
            batch.filter((c) => c.kind === 'create_team').map((c) => lc(c.target)),
        )
        needed.push(...w.teamCapacityChange(creating.size))
        if (w.plan === 'free' && batch.some(({ kind }) => kind === 'invite_user')) {
            needed.push(memberRolesUnavailable())
        }
        const { users } = await this.state()
        const usersById = new Map(users.map((user) => [user.id, user]))
        const counts = new Map<string, number>()
        if (batch.some(({ kind }) => kind === 'archive_team')) {
            const active = w.teams.filter((team) => !team.retiredAt).length + creating.size
            if (batch.filter(({ kind }) => kind === 'archive_team').length >= active) {
                const missingHome = entityChanges(w, w.home)
                if (missingHome.length) needed.push(...missingHome)
                else
                    needed.push(
                        change(
                            'setup_conflict',
                            w.home.name,
                            'Linear requires at least one active team; keep an active team before archiving these teams',
                        ),
                    )
            }
        }
        for (const c of batch) {
            if (c.kind === 'invite_user' || c.kind === 'add_team_member') {
                const teams =
                    c.kind === 'invite_user' || !c.teamId
                        ? [w.home]
                        : [w.home, { name: c.target, id: c.teamId }]
                for (const team of teams) {
                    if (!creating.has(lc(team.name))) needed.push(...entityChanges(w, team))
                }
            }
            if (c.kind !== 'add_team_member' && c.kind !== 'remove_team_member') continue
            const user = usersById.get(c.userId!)!
            const account = w.userByEmail(user.email)!
            const count = counts.get(user.id) ?? w.membershipsOfUser(account.id).length
            counts.set(user.id, count + (c.kind === 'add_team_member' ? 1 : -1))
            if (c.kind === 'remove_team_member' && count <= 1) {
                needed.push(lastTeamChange({ name: c.target, id: c.teamId }, user))
            }
        }
        if (needed.length) {
            return finish(
                needed,
                queue.filter((c) => !failedChanges.some((f) => f.change === c)),
            )
        }

        for (const [index, c] of batch.entries()) {
            const user = c.userId ? usersById.get(c.userId) : undefined
            try {
                await this.fix(c, w, user && w.userByEmail(user.email))
            } catch (e) {
                failedChanges.push({
                    change: c,
                    error: e instanceof Error ? e : new Error(String(e)),
                })
                if (e instanceof ServiceError && e.code === 'LINEAR_FORBIDDEN') {
                    return finish([], batch.slice(index + 1))
                }
            }
        }
        return finish([], [])
    }

    private async fix(c: NeededChange, w: Workspace, found?: LinearUser): Promise<void> {
        switch (c.kind) {
            case 'create_team':
                if (!w.teamNamed(c.target)) {
                    const team = await this.api.createTeam(c.target)
                    w.teams.push(team)
                    if (lc(c.target) === lc(w.home.name)) await this.api.setDefaultTeam(team.id)
                }
                return

            case 'archive_team':
                if (w.teams.filter((team) => !team.retiredAt).length <= 1) {
                    throw new ServiceError(
                        SERVICE,
                        'LAST_TEAM',
                        false,
                        'Linear requires at least one active team',
                    )
                }
                await this.api.deleteTeam(c.target)
                w.teams = w.teams.filter(({ id }) => id !== c.target)
                return

            case 'invite_user':
                if (!found && !w.pendingInvite(c.target)) {
                    w.invites.push(
                        await this.api.invite(lc(c.target), [w.teamNamed(w.home.name).id]),
                    )
                }
                return

            case 'unsuspend_user':
                if (found && !found.active) {
                    await this.api.unsuspendUser(found.id)
                    found.active = true
                }
                return

            case 'add_team_member': {
                const linear = w.teamNamed(c.target)
                if (!found?.active || !linear || !w.teamNamed(w.home.name)) {
                    throw new ServiceError(
                        SERVICE,
                        'NOT_READY',
                        false,
                        `Adding to "${c.target}" needs the team, the home team, and an active Linear user`,
                    )
                }
                if (!w.membershipOf(found.id, linear.id)) {
                    w.memberships.push(await this.api.addMember(linear.id, found.id))
                }
                return
            }

            case 'remove_team_member': {
                const linear = w.teamNamed(c.target)
                const membership = found && linear && w.membershipOf(found.id, linear.id)
                if (!membership) return // already gone
                if (w.membershipsOfUser(found.id).length <= 1) {
                    throw new ServiceError(
                        SERVICE,
                        'LAST_TEAM',
                        false,
                        `${found.email} is in no other Linear team, and Linear won't let someone leave their last one`,
                    )
                }
                await this.api.removeMember(membership.id)
                w.memberships = w.memberships.filter((m) => m.id !== membership.id)
                return
            }

            case 'promote_admin':
            case 'demote_admin': {
                const admin = c.kind === 'promote_admin'
                if (found?.active && found.admin !== admin && !found.owner && !found.isMe) {
                    await this.api.changeRole(found.id, admin ? 'admin' : 'user')
                    found.admin = admin
                }
                return
            }

            case 'cancel_invite': {
                // The target is the invite's id
                if (!w.invites.some((i) => i.id === c.target)) return
                await this.api.cancelInvite(c.target)
                w.invites = w.invites.filter((i) => i.id !== c.target)
                return
            }

            case 'suspend_user':
                if (found?.active && !found.owner && !found.isMe) {
                    await this.api.suspendUser(found.id)
                    found.active = false
                }
                return

            default:
                throw new Error(`Unsupported change kind "${c.kind}"`)
        }
    }
}
