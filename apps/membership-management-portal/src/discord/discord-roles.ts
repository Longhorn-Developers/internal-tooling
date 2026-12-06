import type { Team, TeamUser, User } from '../db/access'
import { execRoles, verticalNames } from '../db/schema'
import type { ExecRole, Vertical } from '../db/schema'
import type { APIRole } from 'discord-api-types/v10'

/** Roles a member should (true) or shouldn't (false) hold. Pure policy: no Discord I/O. */
export type Wanted = Array<[role: string, shouldHave: boolean]>

export const MEMBER_ROLE = 'Members'
const EXEC_BOARD_ROLE = 'Executive Board'

export const norm = (name: string) => name.trim().toLowerCase()
/** Discord breaks equal role positions by snowflake: the older (smaller id) role is higher. */
export const compareRoles = (a: APIRole, b: APIRole) =>
    a.position - b.position || Number(BigInt(b.id) - BigInt(a.id))
export const verticalLabel = (vertical: Vertical) => vertical[0].toUpperCase() + vertical.slice(1)

// "Leads"/"Fellows" across all verticals, or "<Vertical> Leads"/"<Vertical> Fellows"
const rankRole = (vertical: Vertical | undefined, lead: boolean) =>
    `${vertical ? `${verticalLabel(vertical)} ` : ''}${lead ? 'Leads' : 'Fellows'}`
const ranks = [undefined, ...verticalNames]

// Directors also lead their vertical.
const execLeads: Partial<Record<ExecRole, Vertical>> = {
    'Product Director': 'product',
    'SWE Director': 'technical',
    'UX Design Director': 'design',
}

const verticalSuffixes = verticalNames.map((v) => ` | ${verticalLabel(v)}`)

/** A team's role, then one per vertical, in `verticalNames` order. */
export const teamRoleNames = (teamName: string) => [
    teamName,
    ...verticalSuffixes.map((suffix) => teamName + suffix),
]

/** The team name a "<Team> | <Vertical>" role belongs to, if it's one. */
export const teamOfRole = (role: string) => {
    const suffix = verticalSuffixes.find((s) => role.endsWith(s))
    return suffix && role.slice(0, -suffix.length)
}

export const sharedRoleNames = [
    MEMBER_ROLE,
    EXEC_BOARD_ROLE,
    ...execRoles,
    ...ranks.flatMap((v) => [rankRole(v, true), rankRole(v, false)]),
]

const hasEnded = (user: User) => user.status === 'inactive' || user.status === 'alum'

/** A user's assignments that still grant access (none once they've left). */
const live = (user: User, assignments: TeamUser[]) =>
    hasEnded(user) ? [] : assignments.filter((a) => a.userId === user.id)

export const isLead = (user: User, assignments: TeamUser[], team: Team) =>
    live(user, assignments).some((a) => a.teamId === team.id && a.isLead)

/** Active execs can join every team's leads thread; team leads can join their own. */
export const canAccessLeads = (user: User, assignments: TeamUser[], team: Team) =>
    isLead(user, assignments, team) || (!hasEnded(user) && !!user.execRole)

export function teamWanted(user: User, assignments: TeamUser[], team: Team): Wanted {
    const rows = live(user, assignments).filter((a) => a.teamId === team.id)
    const [teamRole, ...verticalRoles] = teamRoleNames(team.name)
    return [
        [teamRole, rows.length > 0],
        ...verticalNames.map((v, i): [string, boolean] => [
            verticalRoles[i],
            rows.some((a) => a.vertical === v),
        ]),
    ]
}

/** Shared ranks follow ALL of a user's assignments, plus the vertical a director leads. */
export function rankWanted(user: User, assignments: TeamUser[]): Wanted {
    const rows = live(user, assignments)
    const directed = hasEnded(user) || !user.execRole ? undefined : execLeads[user.execRole]
    return ranks.flatMap((v): Wanted => {
        const inRank = rows.filter((a) => !v || a.vertical === v)
        return [
            [
                rankRole(v, true),
                inRank.some((a) => a.isLead) || (!!directed && (!v || v === directed)),
            ],
            [rankRole(v, false), inRank.some((a) => !a.isLead)],
        ]
    })
}

export function execWanted(user: User): Wanted {
    const exec = hasEnded(user) ? null : user.execRole
    return [
        [EXEC_BOARD_ROLE, !!exec],
        ...execRoles.map((role): [string, boolean] => [role, role === exec]),
    ]
}

/** Every managed role; applicants' Members role is left alone. */
export function fullWanted(user: User, assignments: TeamUser[], teams: Team[]): Wanted {
    const member: Wanted = user.status === 'applicant' ? [] : [[MEMBER_ROLE, !hasEnded(user)]]
    return [
        ...member,
        ...teams.flatMap((team) => teamWanted(user, assignments, team)),
        ...rankWanted(user, assignments),
        ...execWanted(user),
    ]
}
