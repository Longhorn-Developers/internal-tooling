import { WorkerEntrypoint } from 'cloudflare:workers'
import { MAX_SLUG_LENGTH, statusNames } from './db/schema'
import type { Status, Vertical } from './db/schema'
import { DiscordService } from './discord/discord-service'
import { GitHubService } from './github/github-service'
import { handleGitHubWebhook } from './github/github-webhook'
import { LinearService } from './linear/linear-service'
import { handleNotionEmail } from './notion/notion-email'
import { executiveTeamspaces, NotionService } from './notion/notion-service'
import type {
    ExecRole,
    FailedServices,
    FixResult,
    NeededChange,
    RPCResult,
    Service,
    ServiceResult,
} from './service'
import { teamSlugOf, MembershipDatabase, slugUnavailable } from './db/access'
import type { MembershipState } from './db/access'
import Env = Cloudflare.Env

// TODO: eventually publish types in repo frontend can import

// autoFix attempts at most this many fixable changes per call and defers the rest.
const MAX_FIX_CHANGES = 50

/** The details of a user that can be edited; an empty `githubId` removes it. */
type UserEdits = { name?: string; email?: string; githubId?: string | null; discordId?: string }

const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))

class InactiveUserError extends Error {
    constructor(public readonly userId: string) {
        super(`Attempted to modify an inactive user: ${userId}`)
    }
}

export { NotionSession } from './notion/notion-session'

// Public HTTP goes only to the GitHub webhook; MembershipService has no fetch, so its RPC
// methods are reachable only through service bindings. Email Routing delivers the Notion
// service account's login emails.
export default {
    fetch: handleGitHubWebhook,
    email: handleNotionEmail,
} satisfies ExportedHandler<Env>

// The Worker: other Workers call these methods through the MembershipService RPC binding.
// Each action updates D1 and then runs on every service; every RPC returns the changes the
// services need and the names of those that didn't complete (see RPCResult).
// GitHub App credentials are secrets (see README); GITHUB_ORG/GITHUB_LEADS_TEAM/GITHUB_EXEC_TEAM
// are wrangler vars.
export class MembershipService extends WorkerEntrypoint {
    // instance (so services) per RPC call
    private readonly db = new MembershipDatabase(this.env.membership_db!)
    private readonly allServices: Service[] = [
        new GitHubService(this.env, this.db),
        new DiscordService(this.env, this.db),
        new NotionService(this.env, this.db),
        new LinearService(this.env, this.db),
    ]

    private async run(
        action: (service: Service) => Promise<ServiceResult>,
        services = this.allServices,
    ): Promise<RPCResult> {
        const changes: NeededChange[] = []
        const completedServices: string[] = []
        const failedServices: FailedServices = {}
        for (const service of services) {
            try {
                const result = await action(service)
                changes.push(...(result.changes ?? []))
                if (result.failed) failedServices[service.name] = undefined
                else completedServices.push(service.name)
            } catch (error) {
                const setup = service.setupChange(error)
                if (setup) changes.push(setup)
                failedServices[service.name] = setup ? undefined : toError(error)
            }
        }
        return { changes: changes.length ? changes : undefined, completedServices, failedServices }
    }

    /** For an action with nothing to do: every service is done. */
    private unchanged(): RPCResult {
        return { completedServices: this.allServices.map((s) => s.name), failedServices: {} }
    }

    /** The Notion service account's email is never a member's. */
    private checkEmail(email: string) {
        if (email === this.env.NOTION_SERVICE_EMAIL.toLowerCase())
            throw new Error(`${email} is the Notion service account's email`)
    }

    /** All users, teams and assignments, from D1 only; use the sync methods for service state. */
    async getState(): Promise<MembershipState> {
        return this.db.getState()
    }

    async onboardUser(
        name: string,
        email: string,
        github: string | undefined,
        discord: string,
    ): Promise<RPCResult & { userId: string }> {
        this.checkEmail(email.toLowerCase())
        // *could* error, but really shouldn't
        const user = await this.db.createUser({
            name,
            email: email.toLowerCase(),
            githubId: github?.toLowerCase(),
            discordId: discord.toLowerCase(),
            status: 'active',
        })

        return { userId: user.id, ...(await this.run((s) => s.onboardUser(user))) }
    }

    /** Changes a user's details; a changed GitHub account moves their access in the services. */
    async updateUser(userId: string, edits: UserEdits): Promise<RPCResult> {
        const data = {
            ...(edits.name !== undefined && { name: edits.name }),
            ...(edits.email !== undefined && { email: edits.email.toLowerCase() }),
            ...(edits.githubId !== undefined && {
                githubId: edits.githubId?.toLowerCase() || null,
            }),
            ...(edits.discordId !== undefined && { discordId: edits.discordId.toLowerCase() }),
        }
        if (!Object.keys(data).length) return this.unchanged()
        if (data.email) this.checkEmail(data.email)

        // validates the user
        const { before, after } = await this.db.updateUser(userId, data)

        return this.run((s) => s.updateUser(before, after))
    }

    async addUserToTeam(
        userId: string,
        teamId: string,
        vertical: Vertical,
        isLead: boolean,
    ): Promise<RPCResult> {
        // validates the user and team
        const user = await this.db.getUser(userId)
        if (user.status != 'active') throw new InactiveUserError(userId)

        const team = await this.db.getTeam(teamId)

        // validates the vertical
        await this.db.assignVertical(userId, teamId, vertical, isLead)

        return this.run((s) => s.addUserToTeam(user, team, vertical, isLead))
    }

    async removeUserFromTeam(userId: string, teamId: string): Promise<RPCResult> {
        // validates the user and team
        const user = await this.db.getUser(userId)
        const team = await this.db.getTeam(teamId)

        await this.db.removeUserFromTeam(userId, teamId)

        return this.run((s) => s.removeUserFromTeam(user, team))
    }

    /** Leaving `active` removes the user's teams and access; becoming active again onboards them. */
    async setStatus(userId: string, status: Status): Promise<RPCResult> {
        if (!statusNames.includes(status)) throw new Error(`Invalid status: ${status}`)
        // validates the user
        const { before, after } = await this.db.setStatus(userId, status)
        const active = status === 'active'
        if ((before.status === 'active') === active) return this.unchanged()

        return this.run((s) => (active ? s.onboardUser(after) : s.deactivateUser(after)))
    }

    async makeExec(userId: string, execRole: ExecRole): Promise<RPCResult> {
        // validates the user and exec role
        const { before, after: user } = await this.db.updateUser(userId, { execRole: execRole })

        // services that care about moving between exec roles handle the old one themselves
        return this.run((s) => s.makeExec(user, execRole, before.execRole ?? undefined))
    }

    async removeExec(userId: string): Promise<RPCResult> {
        // validates the user
        const { before, after: user } = await this.db.updateUser(userId, { execRole: null })
        if (!before.execRole) return this.unchanged()

        return this.run((s) => s.removeExec(user, before.execRole!))
    }

    async createTeam(name: string): Promise<RPCResult> {
        const slug = teamSlugOf(name)
        if (
            slugUnavailable(
                slug,
                [
                    this.env.GITHUB_EXEC_TEAM,
                    this.env.GITHUB_LEADS_TEAM,
                    this.env.NOTION_EXEC_GROUP,
                    this.env.NOTION_DESIGN_TEAM,
                    this.env.LINEAR_HOME_TEAM?.trim(),
                    ...executiveTeamspaces(this.env),
                ]
                    .filter(Boolean)
                    .map(teamSlugOf),
            )
        ) {
            throw new Error(
                `Invalid, too long (max ${MAX_SLUG_LENGTH}) or reserved team slug: ${slug}`,
            )
        }
        const team = await this.db.createTeam({ name })

        return this.run((s) => s.createTeam(team))
    }

    async deleteTeam(teamId: string): Promise<RPCResult> {
        const team = await this.db.deleteTeam(teamId)
        if (team == null) return this.unchanged()

        return this.run((s) => s.deleteTeam(team))
    }

    /** Reports how the team differs from D1 in every service. Changes nothing. */
    async syncTeam(teamId: string): Promise<RPCResult> {
        // validates the team
        const team = await this.db.getTeam(teamId)

        return this.run((s) => s.syncTeam(team))
    }

    /** Reports how one user differs from D1 in every service. Changes nothing. */
    async syncUser(userId: string): Promise<RPCResult> {
        // validates the user
        const user = await this.db.getUser(userId)

        return this.run((s) => s.syncUser(user))
    }

    /** Audits all modeled state in one service. Changes nothing. */
    async syncService(service: string): Promise<RPCResult> {
        const found = this.allServices.find((s) => s.name === service)
        if (!found) throw new Error(`Unknown service: ${service}`)

        return this.run((s) => s.syncService(), [found])
    }

    /** Runs syncService on every service. */
    async syncAll(): Promise<RPCResult> {
        return this.run((s) => s.syncService())
    }

    /**
     * Makes the fixable changes; `changes` are those deferred (resubmit them), `failedChanges`
     * those that errored, and `rejected` those that need a person or aren't supported.
     */
    async autoFix(changes: NeededChange[]): Promise<FixResult> {
        const result: FixResult = {
            completedServices: [],
            failedServices: {},
            failedChanges: [],
            rejected: [],
        }
        const known = (change: NeededChange) =>
            this.allServices.some((s) => s.name === change.service)
        result.rejected.push(...changes.filter((change) => !known(change)))

        // Only fixable changes count toward the limit; the rest still go through so their service can reject them.
        // Sort before capping: otherwise a selected prerequisite can land in the deferred batch
        // while its dependant blocks the entire attempted batch.
        const mine = this.allServices.flatMap((s) =>
            s.orderFixes(changes.filter((change) => change.service === s.name)),
        )
        const fixable = mine.filter((change) => change.fixable)
        const attempt = new Set(fixable.slice(0, MAX_FIX_CHANGES))
        const deferred = fixable.slice(MAX_FIX_CHANGES)
        const batch = mine.filter((change) => !change.fixable || attempt.has(change))

        for (const s of this.allServices) {
            const selection = batch.filter((change) => change.service === s.name)
            try {
                const next = await s.autoFix(selection)
                deferred.push(...(next.changes ?? []))
                result.failedChanges.push(...next.failedChanges)
                result.rejected.push(...next.rejected)
                if (next.failed) result.failedServices[s.name] = undefined
                else result.completedServices.push(s.name)
            } catch (error) {
                // A setup problem is a prerequisite (like Discord's bot_setup); nothing was attempted.
                const setup = s.setupChange(error)
                if (setup) {
                    deferred.push(setup)
                    result.rejected.push(...selection)
                }
                result.failedServices[s.name] = setup ? undefined : toError(error)
            }
        }
        if (deferred.length) result.changes = deferred
        return result
    }
}
