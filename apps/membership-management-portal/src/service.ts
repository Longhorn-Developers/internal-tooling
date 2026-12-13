import type { ExecRole, Vertical } from './db/schema'
import { MembershipDatabase, Team, User } from './db/access'
import Env = Cloudflare.Env

export type { ExecRole }

/**
 * Something a service reports: an entity an action needs that doesn't exist, a setup problem,
 * or drift a sync found. Pass them to autoFix to make the fixable ones; the rest need a person
 * (e.g. a wrong github_id in D1).
 */
export type NeededChange = {
    service: string // Service.name of the service that reported it
    kind: string // service-specific, e.g. "create_team"
    teamId?: string // D1 team it is for
    userId?: string // D1 user it is for
    target: string // what is missing or wrong, e.g. a GitHub team slug or repository name
    reason: string // human-readable
    fixable: boolean // whether autoFix can make it
    blocking: boolean // an action can't run until it's fixed: a required entity is missing
}

/** A change autoFix could not make, with the error thrown. */
export type FailedChange = { change: NeededChange; error: Error }

/** What a service returns for one action. `failed` means it didn't run (or finish). */
export type ServiceResult = { changes: NeededChange[]; failed: boolean }

/**
 * `changes` contains deferred work or prerequisites; `failedChanges` contains errors.
 * `rejected` contains selections not attempted (manual, unsupported, or blocked).
 * Errors and blocking prerequisites set `failed`; a work-budget deferral alone does not.
 */
export type FixServiceResult = ServiceResult & {
    failedChanges: FailedChange[]
    rejected: NeededChange[]
}

/** Services that didn't complete, by name. The error is there if the service threw one. */
export type FailedServices = { [service: string]: Error | undefined }

/** What every RPC returns: every service's changes, and which services completed and which didn't. */
export type RPCResult = {
    changes?: NeededChange[]
    completedServices: string[]
    failedServices: FailedServices
}

export type FixResult = RPCResult & { failedChanges: FailedChange[]; rejected: NeededChange[] }

/** A failed call to an external service; its fields survive Workers RPC. */
export class ServiceError extends Error {
    constructor(
        public service: string,
        public code: string,
        public retryable: boolean, // whether retrying can work without changing anything first
        message: string,
    ) {
        super(`${code}: ${message}`)
    }
}

/**
 * One external service (GitHub, Discord, ...) kept in sync with D1. Every service implements
 * all of these; index.ts runs each action on every service.
 *
 * Services only read D1; index.ts writes it.
 *
 * - Actions first check the entities they need. If a required one doesn't exist they change
 *   nothing and return it as a blocking change with `failed: true`. Entities that exist but
 *   aren't set up right may be non-blocking drift; access/privacy problems must block.
 * - Syncs only report what differs from D1 (`failed` stays false); autoFix makes the changes.
 * - Removals are best-effort: only "already gone" counts as done; other failures still fail.
 * - Setup problems (credentials, permissions, the account's access) block like a missing entity:
 *   index.ts turns an error `setupChange` recognizes into that change.
 * - Failed API calls throw ServiceError. External writes cannot be rolled back atomically;
 *   sync current state to recover after a runtime failure.
 */
export abstract class Service {
    abstract readonly name: string

    constructor(
        protected readonly env: Env,
        protected readonly db: MembershipDatabase,
    ) {}

    abstract addUserToTeam(
        user: User,
        team: Team,
        vertical: Vertical,
        isLead: boolean,
    ): Promise<ServiceResult>

    abstract removeUserFromTeam(user: User, team: Team): Promise<ServiceResult>

    abstract onboardUser(user: User): Promise<ServiceResult>

    abstract deactivateUser(user: User): Promise<ServiceResult>

    /** The user's details changed (D1 already has `after`); move their access if the account did. */
    abstract updateUser(before: User, after: User): Promise<ServiceResult>

    /** `previousRole` is the exec role they held before, if any, so a service can drop access only that role gave. */
    abstract makeExec(
        user: User,
        execRole: ExecRole,
        previousRole?: ExecRole,
    ): Promise<ServiceResult>

    /** They're no longer exec at all: remove everything `execRole` gave them. */
    abstract removeExec(user: User, execRole: ExecRole): Promise<ServiceResult>

    abstract createTeam(team: Team): Promise<ServiceResult>

    abstract deleteTeam(team: Team): Promise<ServiceResult>

    /** Reports how the team differs from D1. Changes nothing. */
    abstract syncTeam(team: Team): Promise<ServiceResult>

    /** Reports how one user's access differs from D1. Changes nothing. */
    abstract syncUser(user: User): Promise<ServiceResult>

    /** Audits all modeled state, including every team and org-wide access. Changes nothing. */
    abstract syncService(): Promise<ServiceResult>

    /** Bounded fixes; failures and deferred work returned. */
    abstract autoFix(changes: NeededChange[]): Promise<FixServiceResult>

    /**
     * The blocking, manual change an error stands for if it's a setup problem the service hit
     * before writing anything in this RPC; otherwise undefined, and the error stands.
     */
    setupChange(_error: unknown): NeededChange | undefined {
        return undefined
    }

    /** Put selected prerequisites before their dependants, before index.ts splits the batch. */
    orderFixes(changes: NeededChange[]): NeededChange[] {
        return changes
    }
}
