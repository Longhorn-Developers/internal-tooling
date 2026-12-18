import type { TeamUser, User } from '../db/access'
import type { ExecRole } from '../service'
import type { LinearInvite } from './linear-api'
 
export const norm = (value: string) => value.trim().toLowerCase()
 
/**
 * Exec roles that are Linear workspace admins. Empty on purpose: admin is a lot of power, so nobody
 * gets it until their role is listed here. e.g. ['President', 'SWE Director']
 */
export const ADMIN_EXEC_ROLES: readonly ExecRole[] = []
 
export const grantsAdmin = (role: string | null | undefined) =>
    !!role && (ADMIN_EXEC_ROLES as readonly string[]).includes(role)
 
// Who gets which access, from users.status. ASSUMPTION: adjust to match how statuses are used.
//   'active'            -> should be in the workspace, and in their teams
//   'inactive' / 'alum' -> should be suspended
//   anything else       -> left alone
export const hasEnded = (user: Pick<User, 'status'>) =>
    user.status === 'inactive' || user.status === 'alum'
export const wantsAccess = (user: Pick<User, 'status'>) => user.status === 'active'
 
/** An invite nobody has accepted yet and that hasn't expired. */
export const isPending = (invite: LinearInvite, now = Date.now()) =>
    !invite.acceptedAt && (!invite.expiresAt || Date.parse(invite.expiresAt) > now)
 
/**
 * The D1 teams someone should be in on Linear: every team they have an assignment on, and none once
 * they've left. Linear teams have no verticals or leads (its API can't set team owners), so only
 * which teams matters.
 */
export const wantedTeamIds = (user: Pick<User, 'status'>, rows: TeamUser[]) =>
    new Set(hasEnded(user) ? [] : rows.map((r) => r.teamId))
 
export function groupRows(assignments: TeamUser[]) {
    const grouped = new Map<string, TeamUser[]>()
    for (const row of assignments) {
        const rows = grouped.get(row.userId) ?? []
        rows.push(row)
        grouped.set(row.userId, rows)
    }
    return grouped
}
 