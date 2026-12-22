```txt
npm install
npm run dev
```

```txt
npm run deploy
```

[For generating/synchronizing types based on your Worker configuration run](https://developers.cloudflare.com/workers/wrangler/commands/#types):

```txt
npm run cf-typegen
```

# Membership Management Portal

## Purpose

LHD frequently has new members joining in that need access to software and old members graduating that should be removed from said software. This portal attempts to ease this process of editing permissions for, adding, or removing members of LHD.

## Scope

Currently, we plan to manage accounts for Linear, Figma, Discord, Notion, and Github. This is all software in which users have external accounts and are added into the club's group. What's currently outside of our scope is software the club uses such as Cloudflare and any future SSO.

## Database

The D1 database has three tables: `users`, `teams`, and `team_users`. Users can
belong to multiple teams, with one or more verticals (`product`, `technical`,
`design`) per team. Each assignment has an `isLead` flag, so a vertical can have
co-leads, but a user is either a lead or not within one team and vertical. Users
have a `status` (`applicant`, `active`, `inactive`, `alum`; defaults to
`active`), an optional `execRole`, and optional `dateJoined` / `dateLeft` fields
(`YYYY-MM-DD`). Status and vertical values are enforced with CHECK constraints.

Migration `0003_technical_vertical.sql` converts existing `tech` assignments to `technical`
and replaces the CHECK constraint without changing memberships or lead flags.
Coordinate this migration with deployment: RPC callers must send `technical`, not `tech`;
old workers must not reconcile against the migrated database. Discord's vertical roles are named
from these values too (`Technical Leads`, `<Team> | Technical`).

Teams store a unique, non-null `teamSlug`, generated on insertion and independent of
their display names. GitHub IDs (nullable) and Discord IDs are unique; email uniqueness
uses `lower(email)`. Names are not unique. User creation and editing trim identities and
lowercase email and GitHub IDs; an empty GitHub ID becomes null. Team creation rejects
empty slugs, slugs ending in `-leads` (reserved for each team's GitHub leads subteam; a CHECK
constraint enforces this too), and slugs that equal, or whose subteam slug equals, the exec or
leads group's slug.

Run these commands from this app's directory to initialize remote D1 using the
database binding in `wrangler.jsonc`. No `.env` file is needed with Wrangler login:

```sh
pnpm install
pnpm exec wrangler login
pnpm exec wrangler d1 migrations apply membership-db --remote
```

The initial migration creates the tables. Wrangler tracks applied migrations,
so rerunning is safe.

After changing `src/db/schema.ts`, run `pnpm db:generate`, review and commit
the generated SQL and `drizzle/meta` files, then apply them with the command above. Check that
generated SQL works on D1, which ignores `PRAGMA foreign_keys=OFF` in migrations (see
`0002_team_slug.sql`).
The deployed Worker accesses D1 through `this.env.membership_db`.

## Database access helpers

Use `MembershipDatabase` from `src/db/access.ts` with the D1 binding:

```ts
import { MembershipDatabase } from './db/access';

const db = new MembershipDatabase(this.env.membership_db);
const user = await db.getUser(userId);
await db.assignVertical(userId, teamId, 'technical', true); // as lead
```

Available helpers include `createUser`, `updateUser`, `getUser`,
`getTeamMembers`, `assignVertical`, `removeVertical`, `createTeam`, and `deleteTeam`. Create users and teams before assigning
verticals. `getTeamMembers` returns `{ user, verticals: { vertical, isLead }[] }[]`.
`assignVertical` inserts the assignment or updates `isLead` on an existing one;
assignment/removal helpers return no value. Database errors reject the promise.

## Services

Each external service is a subclass of `Service` (`src/service.ts`), which declares
the same actions for every service. `src/index.ts` runs each action on every
service in `allServices` after writing D1, which is always the source of truth. Failed
external operations do not roll back D1: run sync and apply its current corrections to recover.
The Worker
(`src/index.ts`) exposes them through the `MembershipService` RPC binding:

| Method | Does |
| --- | --- |
| `onboardUser(name, email, github, discord)` | creates an active user; also returns `userId` |
| `addUserToTeam(userId, teamId, vertical, isLead)` | assigns the vertical, then sets up access |
| `removeUserFromTeam(userId, teamId)` | removes every vertical on the team and its access |
| `setStatus(userId, status)` | sets `applicant`/`active`/`inactive`/`alum`. Leaving `active` atomically removes D1 assignments and dates the leaving, then removes external access (services' `deactivateUser`); becoming active again onboards the user (services' `onboardUser`) |
| `updateUser(userId, { name?, email?, githubId?, discordId? })` | edits the user; a changed or removed `githubId` moves their GitHub access (the old account is removed from the org, the new one set up) |
| `makeExec(userId, execRole)` / `removeExec(userId)` | sets the exec role and exec access (services also get the previous role, if any); `removeExec` fully removes exec |
| `createTeam(name)` / `deleteTeam(teamId)` | creates or deletes the team everywhere |
| `syncTeam(teamId)` | reports how the team differs from D1 in every service; changes nothing |
| `syncUser(userId)` | reports how one user differs from D1 in every service; changes nothing |
| `syncService(service)` / `syncAll()` | comprehensively audits all modeled state in one or every service; changes nothing |
| `autoFix(changes)` | attempts up to 50 fixable changes per call (the rest are returned as deferred); also returns `failedChanges: FailedChange[]`, `rejected: NeededChange[]` (manual or unsupported; never attempted), and the deferred changes as `changes` |

Every RPC returns `RPCResult`:
`{ changes?: NeededChange[], completedServices: string[], failedServices: { [service]: Error? } }`
(`src/service.ts`). Every service is in exactly one of the two. A service that didn't complete is a
key in `failedServices`; its value is the error if the service threw one, and undefined if it was
blocked by needed changes (then it changed nothing). Services
return `ServiceResult`, `{ changes: NeededChange[], failed: boolean }`. A `NeededChange` is
`{ service, kind, teamId?, userId?, target, reason, fixable, blocking }`.

Before an action changes anything, each service checks the entities it needs:

- A required entity that doesn't exist (a team, a group, the user's account) comes back as a
  `blocking` change. The service then changes nothing and is listed in `failedServices`.
- An entity that exists but isn't set up right (e.g. missing a repository role) comes back as an
  non-blocking change, and the action still runs and counts as completed.
- A setup problem (credentials, permissions, the service account's access) is a blocking, manual
  change too: GitHub's `app_setup`, Discord's `bot_setup`, Notion's `account_setup`. Any RPC,
  syncs included, reports it, as long as the service hadn't written anything yet; after a write,
  the error stands.
- Removals skip only what's already gone. Any other failure is still an error or a needed change.
- Syncs report drift without writing. Actions and selected fixes check required setup before writing.

Pass `changes` to `autoFix`, which makes the `fixable` ones; the others need a person (e.g. a
wrong `github_id`) and come back in `rejected`, never attempted. Errors and blocking preflight
problems mark a service as failed (`failedServices`); deferred/rejected selections alone do not.
Only some kinds are `blocking` (below); let the user choose which of the rest
to pass. A change with no `userId` isn't about one D1 user: a shared entity, a setup problem,
or an account that isn't in D1.
Unknown kinds and service names are also rejected, not silently discarded or treated as stale.
Every selected fix is validated up front against fresh D1 and service snapshots before writing.
Stale or duplicate selections are returned in `failedChanges`, including already-completed removals
(`StaleNeededChangeError` for GitHub).
A selection that an earlier fix in the same call happens to satisfy (an invitation covering a
team membership) is not a failure. Resubmit the changes `autoFix` returns (they
were deferred); a request-budget guard can defer work before all 50 finish. Completed
writes are not rolled back if a later write fails.
GitHub and Discord selections are dependency-ordered before the 50-change cap is applied, so selected
prerequisites run in earlier batches rather than blocking their dependants in the current batch.
Unselected prerequisites and manual setup problems still block affected fixes before any writes.

Failed API calls throw a `ServiceError` (fields `service`, `code`, `retryable`; GitHub's adds
`status`) whose message starts with its code. Its fields survive Workers RPC, and `autoFix`
returns the thrown error itself in each `failedChanges` entry. Recover failed actions by syncing
current state, not by replaying an old RPC or correction.

### Syncing and `autoFix`

Actions change a service as D1 changes. Syncs and `autoFix` catch everything else: drift from
changes made by hand, or work an action couldn't finish.

1. Run a sync (`syncTeam`, `syncUser`, `syncService` or `syncAll`). It compares D1 with each
   service and returns needed changes without changing anything, e.g.
   `set_teamspace_role: x@utexas.edu should be a teamspace owner of UT Dining`.
2. Review the list. `fixable` changes can be made automatically; the rest need a person (an
   account that isn't in D1, a wrong `github_id`, duplicate teamspaces).
3. Pass the changes you approve to `autoFix`: all of them, or only some (e.g. only additions).
   It re-checks them against a fresh sync first, so a stale or already-made change is never
   applied, then makes the rest: teams before memberships.
4. Resubmit any changes it returns as deferred (the per-call limit), and handle `failedChanges`
   and `rejected`.
5. Run the sync again; once everything matches D1 it returns no changes.

## GitHub

`GitHubService` uses `GitHubOrg` in `src/github/github-api.ts`: an Octokit-backed, per-RPC
snapshot of members, invitations, teams, repository permissions and direct collaborators.
GraphQL reads are paginated; pending org invitation roles come from REST. The first read or write that needs it loads the snapshot; later reads use memory.
Writes skip unchanged state and update the snapshot only after remote success. Team repository
grants are batched with GraphQL, falling back to REST for rejected mutations. Partial successes
update only their own entries. Other writes use REST.

The installed Octokit core does not include the throttling plugin. `github-api.ts` spaces
writes (including GraphQL POSTs) by a second and stops the RPC on a primary/secondary limit,
respecting `Retry-After` and reset headers. Deferred fixes can be resubmitted after that delay.
The 500/550-call guard is a separate runaway-work bound, not an account-wide quota manager.
Concurrent isolates and other callers still share GitHub's quota; nothing here makes external
mutations transactional or retries ambiguous writes automatically.

- Every team has a GitHub team identified by its stored `teamSlug` (initially e.g.
  `UT Dining` → `ut-dining`). Changing the D1 display name does not change its identity.
  When recreating a missing team after a display-name change, its stored slug is used as
  the GitHub name if necessary to preserve that identity.
- GitHub is the source of truth for repositories: a team's repositories are the ones its GitHub
  team has access to. Add or remove them in the GitHub team's settings.
- The team has Write on its repositories. Every active `technical` member, lead or not, is a plain
  member of it. Each team also has a child GitHub team, `<teamSlug>-leads` ("<name> Leads"),
  holding exactly the team's technical leads, with Admin on the same repositories. Team slugs ending
  in `-leads` are rejected so the two never collide. Other verticals get no GitHub access.
  When the parent drops a repository, sync reports a non-blocking, fixable `remove_subteam_repo`
  for any access its leads subteam retains. Applying it removes only that subteam's grant;
  other teams' access stays intact.
- Repositories have team access only: any direct collaborator is reported as
  `remove_repo_collaborator`. (The leads subteam's parent link is set on creation, not audited.)
- Every active technical lead of any team is also on the org-wide leads group, which has the
  `all_repo_maintain` org role ("All-repository maintain": Maintain on every repository,
  including archived repositories and forks).
- Every active exec is on the exec team, which has the `all_repo_admin` org role ("All-repository admin"), and
  is an org owner. Every exec role gets the same access. An exec who also leads a team gets all
  of it; owners get no exemptions.
- The exec and leads groups never have direct repository access, only their org role. Sync reports
  a missing role as `set_{exec,leads}_org_role` and any direct grant a group holds as
  `remove_{exec,leads}_repo`. If the org doesn't have the role at all, `org_role_missing` needs a
  person. The GitHub App needs permission to read and assign organization roles; without it the
  service reports `GITHUB_FORBIDDEN`.
- `GITHUB_EXEC_TEAM` and `GITHUB_LEADS_TEAM` are team *names*: slugified to find the team, used
  as-is to create it. No D1 team may take either name.
- Org membership follows active technical assignments: active users with a technical assignment (and active execs) are in the
  org, nobody else. Joining a technical team invites them; leaving their last technical assignment, losing
  exec with no technical assignment, or being deactivated removes them (owners too). `onboardUser`
  only checks the account exists.
- Only org invitations are ever sent, never repository invitations. New users get one
  `POST /orgs/{org}/invitations` with their org role and all existing teams D1 assigns them
  (including leads subteams and the leads and exec groups when applicable). GitHub doesn't document
  adding someone with a pending invitation to another team, so nothing else is sent until they
  accept: further team memberships and ownership wait. Actions and `syncUser`/`syncService` report that
  as a non-blocking `pending_invite` (needs the invitee); once they accept, the webhook (or the
  next sync and `autoFix`) applies the rest. An invitation's role can't be changed through the API, so an exec
  invited as a member is made an owner after they accept; `removeExec` on a pending owner cancels
  and re-invites them as a member.
- A pending owner invitation for a non-exec is reported as the fixable, non-blocking
  `reinvite_as_member`. The fix checks their current role, cancels the invitation and sends a
  member invitation including their current teams. This is not atomic: if sending fails after
  cancellation, a new sync reports the missing invitation; the old correction is stale.
- Invitations expire after 7 days, and an org can send only 50 per 24 hours (500 once it is a
  month old or on a paid plan; GitHub answers `GITHUB_VALIDATION_FAILED`). An expired invitation
  is just a missing member again, so the next sync reports `invite_to_org`; run the syncs
  periodically, and spread a large first import over days if the org is new.
- Access beyond this is reported by the syncs. Changes for accounts not in D1 have no `userId`.
  Every GitHub team outside the stored D1 slugs and the two reserved groups produces a
  selectable `delete_extra_team` in service-wide sync only; user/team sync never offers
  whole-team deletion. Nothing is deleted just by syncing.

What actions require: `addUserToTeam` needs the team's GitHub team, the user's GitHub account and
(for a lead) the team's leads subteam and the leads group; `makeExec` needs the exec team and the
account; `onboardUser` needs the account. A missing one is a `blocking` change (`create_team`,
`create_subteam`, `create_{exec,leads}_team`, `github_user_not_found`, `team_slug_conflict`) and the
action doesn't run. Blocking depends only on the kind; an action just doesn't check what it doesn't
need, so adding a fellow never reports `create_subteam`. Every other kind is non-blocking, including the repository roles a team or subteam lacks (`set_team_repo_role`,
`set_subteam_repo_role`) and a group's missing org role (`set_{exec,leads}_org_role`).

All sync scopes use one read-only audit. `syncTeam` includes only the chosen team's setup (team and
subteam), memberships, every direct grant on its attached repositories, and account/invitation
issues affecting its active technical members. It excludes other teams' memberships, reserved-group
setup and org-wide corrections.
`syncUser` includes the user's desired and extra memberships, org role, direct
grants, related team setup and required group setup. `syncService("github")` audits every D1
team and relevant account, both reserved groups, all org memberships/invitations, every extra
GitHub team and every direct repository grant, including owners, archived repos and forks.
Orphan repositories remain informational: attach them manually rather than guessing a team.
After an account replacement or team deletion, use service-wide sync to find access belonging
to identities no longer represented in D1. A sync failure is not a clean bill of health;
inspect `failedServices`. Snapshots are not atomic with concurrent external edits.

GitHub account existence is checked only for active users. Inactive users' remaining access is
still reported for removal; an unwanted owner is removed rather than also being offered a demotion.

When a user accepts their
org invitation the webhook runs `addUserToTeam` for each of their technical teams and `makeExec` if
they're an exec. That also covers teams, roles or an exec role changed while they were pending
(an invitation's own role can't change). A blocking change fails that action, to be fixed later,
and a user who shouldn't be in the org is only reported (`remove_org_member`).

Change kinds: `create_team`, `create_subteam`, `delete_extra_team`, `set_team_member`,
`remove_team_member`, `set_subteam_member`, `remove_subteam_member`, `set_team_repo_role`,
`set_subteam_repo_role`, `remove_subteam_repo`, `remove_repo_collaborator`, `create_{exec,leads}_team`,
`set_{exec,leads}_org_role`, `remove_{exec,leads}_repo`, `add_{exec,leads}_member`, `remove_{exec,leads}_member`,
`make_org_owner`, `demote_owner`, `invite_to_org`, `reinvite_as_member`, `remove_org_member` are fixable;
`github_user_not_found`, `no_github_account`, `pending_invite`, `orphan_repo`, `team_slug_conflict`,
`org_role_missing` need a person.
A change's `target` is a login, repository, or team name, or `repo/login` for per-user
repository access.

| Error code | Usually means | Resolve |
| --- | --- | --- |
| `GITHUB_BAD_CREDENTIALS` | wrong or revoked app secrets | fix the secrets |
| `GITHUB_NOT_FOUND` | something was deleted since the check | run `syncTeam`, then `autoFix` |
| `GITHUB_FORBIDDEN` | the GitHub App lacks a permission | fix the app, then retry |
| `GITHUB_RATE_LIMITED` | too many requests | retry after a few minutes |
| `GITHUB_VALIDATION_FAILED` | GitHub rejected it (e.g. no free seats, or the daily invitation limit) | fix in GitHub by hand, or wait |
| `GITHUB_UNAVAILABLE` | GitHub outage | retry |
| `GITHUB_ERROR` | anything else | see the message |

Setup: an org owner creates a GitHub App owned by the org (org Settings → Developer settings →
GitHub Apps) with **Organization → Members** and **Repository → Administration** set to read and
write and the webhook below, then installs it on the org with access to all repositories. Each org
needs its own app (e.g. LHD-Staging for testing, Longhorn-Developers for production).

Webhook: set the app's webhook URL to `https://webhook.longhorndevelopers.org/mmp-github`
(`webhook.staging.…` for staging), choose a secret, store it as `GITHUB_WEBHOOK_SECRET`, and
subscribe the app to the **Organization** event. On `member_added` (an org invitation was
accepted) the Worker re-applies the user's team, repository and owner access
(`GitHubService.onJoinedOrg`), after replying `202` since GitHub gives up after 10 seconds.
Deliveries are rejected unless their `X-Hub-Signature-256` matches. This is the Worker's only HTTP
surface; the RPC methods are on `MembershipService`, reachable only through service bindings.
GitHub doesn't redeliver failed deliveries, so `syncAll` and `autoFix` remain the backstop.

GitHub downloads the private key as PKCS#1, but Workers only accept PKCS#8, so convert it once:

```sh
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in app.private-key.pem -out app-pkcs8.pem
```

Then store the app ID, installation ID (the number at the end of the installation's settings
URL), and converted key as secrets:

```sh
pnpm exec wrangler secret put GITHUB_APP_ID
pnpm exec wrangler secret put GITHUB_APP_INSTALLATION_ID
pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < app-pkcs8.pem
pnpm exec wrangler secret put GITHUB_WEBHOOK_SECRET
```

For local testing, put the same values in `.dev.vars` (gitignored) with `GITHUB_ORG=LHD-Staging`
to override the production org; the key can be quoted across lines or use `\n` escapes.

`GITHUB_ORG`, `GITHUB_EXEC_TEAM` and `GITHUB_LEADS_TEAM` are vars set in the dashboard
(`keep_vars` keeps them on deploy), like the Discord ones below.


## Discord

`discord-api.ts` wraps `@discordjs/rest` (rate-limit queues and retries), `discord-roles.ts` is pure
role policy, and `discord-service.ts` is the `DiscordService`. Requests are stateless REST, so
there's no session to cache. Wrangler vars/secrets: `DISCORD_APP_ID`, `DISCORD_GUILD_ID`, `DISCORD_TOKEN`.

Every operation plans against one snapshot of D1 and the server (reads only), then:

- **syncs** report the plan and change nothing;
- **actions** apply their part of the plan only if nothing blocks it. Granting actions stop for any
  blocking change; revoking actions (`removeUserFromTeam`, `deactivateUser`, `removeExec`,
  `deleteTeam`) never wait for something to be created and only stop for setup problems;
- **`autoFix`** applies selections a fresh sync still reports, after rejecting stale or duplicate
  ones and blocking on a setup problem touching the selection, a Discord limit, or a prerequisite
  the selection leaves out. Creations come first, so one pass fixes everything a sync reported.

Only bot-wide problems (access, permissions, the Server Members Intent) block everything. The rest
(ambiguous names, a channel's overwrites, onboarding) block only operations that touch that role,
channel or the onboarding question. All onboarding changes are applied in one write.

A write failing partway can't be rolled back; sync again to see what's left.

- `users.discord_id` is the Discord **username**, matched exactly against the member list (listed
  once per RPC; needs the Server Members Intent). A wrong or changed username shows up as
  `user_not_in_guild`. Leads-thread changes target Discord user ids.
- Roles are found by name (`Members`, `Leads`, `Technical Leads`, `<Team>`, `<Team> | Technical`,
  exec roles, ...). Exec roles come from `users.exec_role`; directors also get their vertical's
  Leads roles. Moving between exec roles is planned from D1, so the old role's access is dropped.
- Each team has a channel named by its `team_slug` in **Project Channels** with the category's
  permissions (`sync_channel` moves it there or resets drifted overwrites), and a private `Leads`
  thread with invitations disabled whose members are the team's leads, all active execs, and the bot. Team
  membership actions also remove anyone else from it. (Admins and anyone with
  Manage Threads can also see private threads.) A new team member gets a best-effort welcome embed,
  sent only by the action that first gives them the team role.
- Execs are added to every team's leads thread when promoted, and to newly created teams' threads.
  Removing exec drops that access except on teams they still lead; deactivation removes it entirely.
  Syncs report missing or extra memberships for selected `autoFix` to repair.
- `deleteTeam` empties the leads thread, deletes the team's roles, drops its onboarding option and
  recomputes former members' shared ranks (`Leads`, `<Vertical> Fellows`, ...).
- The onboarding question "Which projects do you want to follow?" offers one option per team,
  pointing only at its channel. Other questions are never touched.
- `bot_setup` and `setup_conflict` changes need a person; their reasons say what to fix and include
  the install link where relevant. They cover: the bot missing from the server, missing permissions
  (`DISCORD_PERMISSIONS_REQUIRED`, server-wide or through channel overwrites), roles at or above the
  bot's, the Server Members Intent (Developer Portal), Community (for onboarding), ambiguous names,
  and Discord's limits.
- Channels are never deleted for you: `deleteTeam` and `syncService` report optional `delete_channel`
  changes (targeting channel ids), applied only if you pass them to `autoFix` and onboarding no
  longer uses the channel. `syncService` also reports optional `delete_role` for `<Team> | <Vertical>`
  roles (and their `<Team>` role) that match no team. `createTeam` never adopts a same-named channel
  from outside the category.

`syncService` also reports `remove_orphan_leads_member` for leftover leads-thread members;
its target is `<thread id>/<Discord user id>` so cleanups in different orphan channels remain distinct.

## Notion

`notion-api.ts` calls the private endpoints Notion's web app uses, signed in as a workspace-owner
service account. They're undocumented and can change without notice. In addition to
`NOTION_WORKSPACE_ID`, `NOTION_SERVICE_USER_ID`, and `NOTION_SERVICE_EMAIL`, set these vars in
the Worker dashboard and shared `.dev.vars`:

| Variable | Value |
| --- | --- |
| `NOTION_EXEC_GROUP` | `Executive Board` |
| `NOTION_DESIGN_TEAM` | `Design Team` |
| `NOTION_EXECUTIVE_TEAMSPACES` | `Communications, Administrative` |

`NOTION_EXECUTIVE_TEAMSPACES` is a comma-separated list of one or more distinct teamspace names.
Spaces around each name are ignored. These names are reserved, along with the exec and design
names, when creating D1 teams.

- **Login:** the `NotionSession` Durable Object holds the session. Without one it emails
  `NOTION_SERVICE_EMAIL` a login code; Email Routing hands that email to the worker's `email`
  handler, which finishes the login. An RPC waits up to a minute after the email was sent; until
  then it reports `account_setup` (`NOTION_LOGGING_IN`). Sessions are renewed after 30 days. Each
  step logs a `Notion login:` line (never the code or session).
- **Who gets what:** each D1 team has a group and an open teamspace with the team's name. Active
  members join the group; leads own the group and are direct owners of the teamspace. The team
  group is a teamspace member and the Executive Board group is a teamspace owner. Design Team
  follows the same rules across design assignments on every team. Active execs are owners of the
  Executive Board group, which also owns the closed teamspaces listed in `NOTION_EXECUTIVE_TEAMSPACES`.
  Users are matched by email. Anyone outside the managed rosters is removed from the workspace,
  except the service account.
- **Workspace roles:** execs are workspace owners; everyone else gets the plan's non-owner role
  (`member` on Plus and up, `restricted_member` on Free), read from the workspace's plan only when
  needed. Actions set the role of someone new to the workspace, `makeExec` promotes and
  `removeExec` demotes. Sync reports incorrect roles as `set_workspace_role` changes, including
  existing restricted members who should become regular members on Plus and up. The
  service account is kept, and no D1 user may have its email. A workspace plan that only offers
  restricted membership for a lead reports `group_owner_role`: restricted members can't own groups.
- **Blocking:** missing groups or teamspaces and archived teamspaces must be created or restored
  first. Duplicate names and ownership or group management problems need an admin. `createTeam`
  does not adopt an existing Notion group or teamspace. The service account needs ownership of
  teamspaces it manages, including Communications and Administrative.
- **Sync and fixes:** sync checks the open/closed setting, direct user and group grants on managed
  teamspaces, and member roles and strays in managed groups. The default teamspace and archived
  teamspaces are exempt. Unmanaged active teamspaces are reported for archiving; unrelated groups
  are left alone. Before attaching a group, fix its stray members so they don't gain access.
  Run sync again after creating or restoring missing resources to see their membership changes.
- **Deletion:** deleting a team archives the teamspace, clears the team's managed group
  memberships, and removes people from the workspace if they have no remaining managed access.

## Linear

`linear-api.ts` is a typed GraphQL client, `linear-members.ts` defines which statuses should have
access, and `linear-service.ts` reconciles Linear with D1. Set `LINEAR_HOME_TEAM` to
`Longhorn Developers` in the dashboard or `.dev.vars`. The secret `LINEAR_API_KEY` must be a
workspace admin's personal API key; missing or rejected credentials are reported as
`missing_permissions`.

D1 teams match Linear teams by name and D1 users match Linear users by email, so D1 stores no Linear
ids. The setup:

- every D1 team has a Linear team, and its members are members of it;
- a **home team**, named by the `LINEAR_HOME_TEAM` var, exists and everyone is a member;
- execs (any `exec_role`) are workspace admins;
- team ownership is managed separately in Linear.

- Actions load the workspace, check everything they need (the team, the home team, an active
  account) and change nothing if a blocking change is reported (`create_team`, `invite_user`,
  `unsuspend_user`, ...).
- `onboardUser` invites the user into the home team (an existing account is just added to it).
- When `autoFix` creates the home team, it also enables Linear's native auto-join setting. Linear's
  public API exposes this setting for updates but not reads, so sync cannot detect drift for an
  existing home team.
- `deactivateUser` suspends the account and cancels a pending invite; it keeps their team memberships.
- Linear won't remove someone from their last team: removals report `last_team_membership` instead.
- Sync reports both missing and stale workspace admin access for active members; `autoFix` can
  promote or demote them. The workspace owner and API-key account are protected from demotion.
- `deleteTeam` archives the matching Linear team. Linear permanently deletes it and its issues
  after 30 days.
- `syncService('linear')` reports `archive_team` for visible active teams outside D1 and the
  configured home team. `autoFix` archives only selected changes that are still current.
- Before writing, Linear checks team capacity (two active teams on Free, five on Basic). Free
  workspaces make all members admins, so the portal reports a blocker rather than sending an
  admin invite in place of a regular-member invite.
