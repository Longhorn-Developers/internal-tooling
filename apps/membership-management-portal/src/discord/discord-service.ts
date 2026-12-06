import {
    ApplicationFlags,
    ChannelType,
    GuildFeature,
    GuildOnboardingPromptType,
    OverwriteType,
    PermissionFlagsBits,
} from 'discord-api-types/v10'
import type {
    APIGuildChannel,
    APIGuildOnboarding,
    APIOverwrite,
    APIRole,
    APIThreadChannel,
    RESTAPIGuildOnboardingPrompt,
} from 'discord-api-types/v10'
import type { MembershipState, Team, User } from '../db/access'
import type { Vertical } from '../db/schema'
import { Service, ServiceError } from '../service'
import type { FailedChange, FixServiceResult, NeededChange, ServiceResult } from '../service'
import {
    DISCORD_PERMISSIONS_REQUIRED,
    DiscordApi,
    SERVICE,
    installUrl,
    permissionNames,
} from './discord-api'
import type { Member } from './discord-api'
import {
    MEMBER_ROLE,
    canAccessLeads,
    compareRoles,
    execWanted,
    fullWanted,
    norm,
    rankWanted,
    sharedRoleNames,
    teamOfRole,
    teamRoleNames,
    teamWanted,
    verticalLabel,
} from './discord-roles'
import type { Wanted } from './discord-roles'

const CATEGORY = 'Project Channels' // every team channel lives here
const LEADS_THREAD = 'Leads' // private thread in each team channel, for the team's leads only
const PROMPT = 'Which projects do you want to follow?' // the onboarding question this service owns

/** Which actions apply a kind: grants, revocations, or entity creation. */
type Applier = 'members' | 'removals' | 'entities'
type KindInfo = { blocking?: true; manual?: true; by?: Applier[]; needs?: string[] }

/**
 * Every change this service reports, in the order they're applied: entities before what needs them,
 * grants before revocations, deletions last. `manual` ones need a person. `blocking` ones stop an
 * action that would need them, before it changes anything. `by` says which actions apply the kind
 * (the rest only report it), and `needs` what has to exist first, which autoFix checks.
 */
const kinds = {
    bot_setup: { blocking: true, manual: true },
    setup_conflict: { blocking: true, manual: true },
    user_not_in_guild: { blocking: true, manual: true },
    create_role: { blocking: true, by: ['entities'] },
    create_category: { blocking: true, by: ['entities'] },
    create_channel: { blocking: true, by: ['entities'], needs: ['create_category'] },
    sync_channel: { needs: ['create_category'] },
    create_leads_thread: { blocking: true, by: ['entities'], needs: ['create_channel'] },
    secure_leads_thread: { blocking: true, by: ['entities'], needs: ['create_channel'] },
    add_role: { by: ['members'], needs: ['create_role'] },
    add_leads_member: {
        by: ['members', 'entities'],
        needs: ['create_channel', 'create_leads_thread', 'secure_leads_thread'],
    },
    remove_role: { by: ['members', 'removals'] },
    remove_leads_member: { by: ['members', 'removals'] },
    remove_orphan_leads_member: {},
    delete_role: { by: ['removals'] },
    // Applied together, in one onboarding write.
    set_onboarding_option: { by: ['entities'], needs: ['create_channel'] },
    remove_onboarding_option: { by: ['removals'] },
    delete_channel: {}, // optional: only when a person passes it to autoFix
} satisfies Record<string, KindInfo>
type Kind = keyof typeof kinds

const ORDER = Object.keys(kinds)
const infoOf = (kind: string): KindInfo | undefined =>
    Object.hasOwn(kinds, kind) ? (kinds as Record<string, KindInfo>)[kind] : undefined
const isOnboarding = (c: NeededChange) => c.kind.endsWith('_onboarding_option')

const optionTitle = (team: Team) => team.name.slice(0, 50) // Discord's option title limit

/** Overwrites in a comparable form; a channel synced with its category has the same ones. */
const overwrites = (channel: APIGuildChannel) =>
    JSON.stringify(
        (channel.permission_overwrites ?? [])
            .map(({ id, type, allow, deny }) => ({ id, type, allow, deny }))
            .sort((a, b) => a.id.localeCompare(b.id)),
    )

const need = <T>(value: T | undefined, what: string): T => {
    if (value === undefined)
        throw new ServiceError(SERVICE, 'MISSING_ENTITY', false, `${what} doesn't exist`)
    return value
}

const memo = <K, V>(cache: Map<K, Promise<V>>, key: K, load: () => Promise<V>) => {
    const hit = cache.get(key)
    if (hit) return hit
    const value = load()
    cache.set(key, value)
    return value
}

/** Someone who hasn't joined yet doesn't block a sync or a revocation. */
const joinLater = (c: NeededChange) =>
    c.kind === 'user_not_in_guild' ? { ...c, blocking: false } : c

/** One RPC's view of the server. Reads are cached; writes update it so later steps see them. */
class Server {
    /** Setup problems that only block what touches their target (a role or channel name, or the prompt). */
    readonly scoped: NeededChange[] = []
    private active?: Promise<APIThreadChannel[]>
    private onboardingState?: Promise<APIGuildOnboarding>
    private byUsername?: Promise<Map<string, Member>>
    private readonly archived = new Map<string, Promise<APIThreadChannel[]>>()
    private readonly threadMembers = new Map<string, Promise<Set<string>>>()

    constructor(
        readonly api: DiscordApi,
        readonly roles: APIRole[],
        readonly channels: APIGuildChannel[],
        readonly community: boolean,
        readonly top: APIRole | undefined, // the bot can only manage roles below its highest role
    ) {}

    problems(...names: string[]) {
        const keys = new Set(names.map(norm))
        return this.scoped.filter((c) => keys.has(norm(c.target)))
    }

    role(name: string) {
        return this.roles.find((r) => !r.managed && norm(r.name) === norm(name))
    }

    get category() {
        return this.channels.find(
            (c) => c.type === ChannelType.GuildCategory && norm(c.name) === norm(CATEGORY),
        )
    }

    channel(slug: string) {
        return this.channels.find((c) => c.type === ChannelType.GuildText && c.name === slug)
    }

    /** The member with this username; every member is listed once per RPC. */
    async member(username: string) {
        this.byUsername ??= this.api
            .members()
            .then((all) => new Map(all.map((m) => [m.user.username.toLowerCase(), m])))
        return (await this.byUsername).get(norm(username))
    }

    activeThreads() {
        return (this.active ??= this.api.activeThreads())
    }

    /** Every thread named like the leads thread in the team's channel, active or archived. */
    async leads(slug: string): Promise<APIThreadChannel[]> {
        const channel = this.channel(slug)
        if (!channel) return []
        const archived = memo(this.archived, channel.id, () =>
            this.api.archivedPrivateThreads(channel.id),
        )
        return [...(await this.activeThreads()), ...(await archived)].filter(
            (t) => t.parent_id === channel.id && t.name === LEADS_THREAD,
        )
    }

    threadMemberIds(threadId: string) {
        return memo(this.threadMembers, threadId, () => this.api.threadMemberIds(threadId))
    }

    onboarding() {
        return (this.onboardingState ??= this.api.onboarding())
    }

    setOnboarding(onboarding: APIGuildOnboarding) {
        this.onboardingState = Promise.resolve(onboarding)
    }
}

/** D1, the server, and the problems that stop the bot acting at all. */
type Loaded = { state: MembershipState; s: Server; problems: NeededChange[] }

/**
 * Keeps Discord in line with D1. Every operation plans against one snapshot (all reads), then
 * either reports the plan (syncs) or, if nothing blocks it, applies its part (actions, autoFix).
 */
export class DiscordService extends Service {
    readonly name = SERVICE

    private readonly api = new DiscordApi(this.env)
    // Only context D1 cannot recover: a deleted team's channel and updateUser's old account.
    private readonly context = new WeakMap<NeededChange, { slug?: string; member?: string }>()
    private loaded?: Promise<Loaded>

    private change(
        kind: Kind,
        target: string,
        reason: string,
        ctx: { team?: Team; user?: User; member?: string; slug?: string } = {},
    ): NeededChange {
        const info: KindInfo = kinds[kind]
        const change = {
            service: SERVICE,
            kind,
            target,
            reason,
            ...(ctx.team && { teamId: ctx.team.id }),
            ...(ctx.user && { userId: ctx.user.id }),
            fixable: !info.manual,
            blocking: !!info.blocking,
        }
        this.context.set(change, { slug: ctx.slug ?? ctx.team?.teamSlug, member: ctx.member })
        return change
    }

    /** Duplicates collapse; the same role on two Discord accounts (updateUser) doesn't. */
    private dedupe(changes: NeededChange[]) {
        const key = (c: NeededChange) =>
            [c.kind, c.target, c.userId, c.teamId, this.context.get(c)?.member].join('|')
        return [...new Map(changes.map((c) => [key(c), c])).values()]
    }

    private load(): Promise<Loaded> {
        return (this.loaded ??= (async () => {
            const { api } = this
            const state = await this.db.getState()
            const setup = (target: string, reason: string) =>
                this.change('bot_setup', target, `${reason} Install link: ${installUrl(api.botId)}`)
            try {
                const [guild, channels, bot, app] = await Promise.all([
                    api.guild(),
                    api.channels(),
                    api.member(api.botId),
                    api.application(),
                ])
                const held = guild.roles.filter(
                    (r) => r.id === guild.id || bot?.roles.includes(r.id),
                )
                const base = held.reduce((p, r) => p | BigInt(r.permissions), 0n)
                const admin = (base & PermissionFlagsBits.Administrator) !== 0n
                const missing = (perms: bigint) =>
                    admin ? 0n : DISCORD_PERMISSIONS_REQUIRED & ~perms
                const s = new Server(
                    api,
                    guild.roles,
                    channels,
                    guild.features.includes(GuildFeature.Community),
                    held.reduce<APIRole | undefined>(
                        (top, role) => (!top || compareRoles(role, top) > 0 ? role : top),
                        undefined,
                    ),
                )

                const problems: NeededChange[] = []
                if (!bot) problems.push(setup(api.botId, "The bot isn't in the server."))
                else if (missing(base)) {
                    const names = permissionNames(missing(base)).join(', ')
                    problems.push(setup('permissions', `The bot is missing ${names}.`))
                }
                if (
                    !(
                        (app.flags ?? 0) &
                        (ApplicationFlags.GatewayGuildMembers |
                            ApplicationFlags.GatewayGuildMembersLimited)
                    )
                ) {
                    problems.push(
                        this.change(
                            'bot_setup',
                            'Server Members Intent',
                            `Turn on the Server Members Intent at https://discord.com/developers/applications/${api.botId}/bot; finding members and listing leads-thread members need it.`,
                        ),
                    )
                }
                if (!bot || problems.length) return { state, s, problems }

                // The rest only blocks operations that touch the names involved.
                const conflict = (target: string, reason: string) =>
                    s.scoped.push(this.change('setup_conflict', target, reason))

                // Category/channel overwrites can take away what the bot has server-wide.
                const slugs = new Set(state.teams.map((t) => t.teamSlug))
                const category = s.category
                for (const c of channels.filter(
                    (c) =>
                        (category && (c.id === category.id || c.parent_id === category.id)) ||
                        slugs.has(c.name),
                )) {
                    const list = c.permission_overwrites ?? []
                    const perms = [
                        list.filter((o) => o.id === guild.id),
                        list.filter(
                            (o) =>
                                o.type === OverwriteType.Role &&
                                o.id !== guild.id &&
                                bot.roles.includes(o.id),
                        ),
                        list.filter((o) => o.type === OverwriteType.Member && o.id === api.botId),
                    ].reduce(
                        (p: bigint, group: APIOverwrite[]) =>
                            (p & ~group.reduce((d, o) => d | BigInt(o.deny), 0n)) |
                            group.reduce((a, o) => a | BigInt(o.allow), 0n),
                        base,
                    )
                    if (missing(perms)) {
                        const names = permissionNames(missing(perms)).join(', ')
                        s.scoped.push(
                            setup(
                                c.name,
                                `The bot is missing ${names} in "${c.name}"; fix its permission overwrites.`,
                            ),
                        )
                    }
                }

                // Names must pick out exactly one thing.
                const owners = new Map<string, string>()
                for (const [owner, names] of [
                    ['the shared roles', ['@everyone', ...sharedRoleNames]] as const,
                    ...state.teams.map((t) => [t.name, teamRoleNames(t.name)] as const),
                ]) {
                    for (const name of names) {
                        const key = norm(name)
                        if (name.length > 100)
                            conflict(
                                name,
                                `Role name "${name}" is over Discord's 100 characters; shorten the team name.`,
                            )
                        if (owners.has(key))
                            conflict(
                                name,
                                `Role "${name}" would belong to both ${owners.get(key)} and ${owner}; rename a team.`,
                            )
                        else if (
                            guild.roles.filter((r) => !r.managed && norm(r.name) === key).length > 1
                        ) {
                            conflict(name, `Several roles are named "${name}"; rename the extras.`)
                        }
                        owners.set(key, owner)
                    }
                }
                const titles = state.teams.map(optionTitle)
                if (new Set(titles).size < titles.length) {
                    conflict(
                        PROMPT,
                        'Two team names share their first 50 characters, which onboarding options are cut to; rename one.',
                    )
                }
                for (const [type, name] of [
                    [ChannelType.GuildCategory, CATEGORY] as const,
                    ...state.teams.map((t) => [ChannelType.GuildText, t.teamSlug] as const),
                ]) {
                    if (
                        channels.filter((c) => c.type === type && norm(c.name) === norm(name))
                            .length > 1
                    ) {
                        conflict(name, `Several channels are named "${name}"; rename the extras.`)
                    }
                }
                return { state, s, problems }
            } catch (e) {
                if (!(e instanceof ServiceError) || e.retryable) throw e
                return {
                    state,
                    s: new Server(api, [], [], false, undefined),
                    problems: [
                        setup(
                            api.guildId,
                            `The bot can't read the server (${e.message}); check DISCORD_TOKEN, DISCORD_APP_ID and DISCORD_GUILD_ID.`,
                        ),
                    ],
                }
            }
        })())
    }

    // ---------- Planning: reads only ----------

    /** The server member a D1 user's Discord username names, or why there isn't one. */
    private async resolve(s: Server, user: User): Promise<Member | NeededChange> {
        return (
            (await s.member(user.discordId)) ??
            this.change(
                'user_not_in_guild',
                user.discordId || user.id,
                `Discord user "${user.discordId}" isn't in the server (not joined yet, or the username in D1 is wrong).`,
                { user },
            )
        )
    }

    /** Every D1 user who's in the server, by Discord user id. */
    private async people(s: Server, state: MembershipState) {
        const people = new Map<string, User>()
        for (const user of state.users) {
            const member = await s.member(user.discordId)
            if (member) people.set(member.user.id, user)
        }
        return people
    }

    /** Makes `member` hold exactly the roles `wanted` says; missing roles come with their creation. */
    private roleChanges(s: Server, user: User, member: Member | NeededChange, wanted: Wanted) {
        if ('kind' in member) return wanted.some(([, yes]) => yes) ? [member] : []
        const ctx = { user, member: member.user.id }
        return wanted.flatMap(([name, yes]) => {
            const role = s.role(name)
            if (yes === (!!role && member.roles.includes(role.id))) return []
            return [
                ...s.problems(name),
                ...(role ? [] : [this.change('create_role', name, `Role "${name}" doesn't exist`)]),
                yes
                    ? this.change('add_role', name, `Should have "${name}"`, ctx)
                    : this.change('remove_role', name, `Should not have "${name}"`, ctx),
            ]
        })
    }

    /** The team's leads thread, nothing if there isn't one, or the conflict that makes it unusable. */
    private async thread(
        s: Server,
        slug: string,
    ): Promise<APIThreadChannel | undefined | NeededChange> {
        const found = await s.leads(slug)
        return found.length > 1 || found.some((t) => t.type !== ChannelType.PrivateThread)
            ? this.change(
                  'setup_conflict',
                  slug,
                  `#${slug} has several "${LEADS_THREAD}" threads or a public one; keep one private thread.`,
              )
            : found[0]
    }

    /** The team's roles, channel (in the category, with its permissions) and private leads thread. */
    private async teamChanges(s: Server, team: Team, withThread: boolean) {
        const slug = team.teamSlug
        const ctx = { team }
        const { category } = s
        const channel = s.channel(slug)
        const roles = teamRoleNames(team.name)
        const changes = [
            ...s.problems(slug, CATEGORY, ...roles),
            ...roles
                .filter((name) => !s.role(name))
                .map((name) => this.change('create_role', name, `Role "${name}" doesn't exist`)),
        ]
        if (!category)
            changes.push(
                this.change('create_category', CATEGORY, `Category "${CATEGORY}" doesn't exist`),
            )
        if (!channel)
            changes.push(this.change('create_channel', slug, `#${slug} doesn't exist`, ctx))
        else if (!category || channel.parent_id !== category.id) {
            changes.push(
                this.change('sync_channel', slug, `#${slug} should be in "${CATEGORY}"`, ctx),
            )
        } else if (overwrites(channel) !== overwrites(category)) {
            changes.push(
                this.change(
                    'sync_channel',
                    slug,
                    `#${slug}'s permissions should match "${CATEGORY}"`,
                    ctx,
                ),
            )
        }
        if (!withThread) return changes
        if (s.problems(slug).length) return changes
        const thread = await this.thread(s, slug)
        if (!thread)
            changes.push(
                this.change(
                    'create_leads_thread',
                    slug,
                    `#${slug} has no private "${LEADS_THREAD}" thread`,
                    ctx,
                ),
            )
        else if ('kind' in thread) changes.push(thread)
        else if (thread.thread_metadata?.invitable !== false) {
            changes.push(
                this.change(
                    'secure_leads_thread',
                    slug,
                    `Members of #${slug}'s leads thread can invite others`,
                    ctx,
                ),
            )
        }
        return changes
    }

    /**
     * Leads-thread membership: the team's leads and all execs in D1, plus the bot. With `only`, just that
     * member's place in it; otherwise everyone's, so anyone else in the thread is removed.
     */
    private async leadsChanges(
        s: Server,
        state: MembershipState,
        team: Team,
        only?: { id: string; user: User; relevant: boolean },
    ) {
        const problems = s.problems(team.teamSlug)
        if (problems.length) return only && !only.relevant ? [] : problems
        const thread = await this.thread(s, team.teamSlug)
        if (thread && 'kind' in thread) return only && !only.relevant ? [] : [thread]
        const inThread = thread ? await s.threadMemberIds(thread.id) : new Set<string>()
        const people = only ? new Map([[only.id, only.user]]) : await this.people(s, state)
        const want = new Set(
            [...people]
                .filter(
                    ([, u]) =>
                        state.teams.some((t) => t.id === team.id) &&
                        canAccessLeads(u, state.assignments, team),
                )
                .map(([id]) => id),
        )
        const where = `#${team.teamSlug}'s private "${LEADS_THREAD}" thread`
        return [
            ...problems,
            ...(only ? [only.id] : [...new Set([...want, ...inThread])]).flatMap((id) => {
                const ctx = { team, user: people.get(id), member: id }
                if (want.has(id) && !inThread.has(id))
                    return [this.change('add_leads_member', id, `Should be in ${where}`, ctx)]
                if (!want.has(id) && inThread.has(id) && id !== s.api.botId)
                    return [
                        this.change('remove_leads_member', id, `Should not be in ${where}`, ctx),
                    ]
                return []
            }),
        ]
    }

    /** The follow-projects question offers each of `teams` (only its channel); drops options `remove` picks. */
    private async onboardingChanges(s: Server, teams: Team[], remove: (title: string) => boolean) {
        if (!s.community) {
            return teams.length
                ? [
                      this.change(
                          'bot_setup',
                          PROMPT,
                          `Enable Community in Server Settings so the bot can manage onboarding. Install link: ${installUrl(s.api.botId)}`,
                      ),
                  ]
                : []
        }
        const prompts = (await s.onboarding()).prompts.filter((p) => p.title === PROMPT)
        if (prompts.length > 1)
            return [
                this.change(
                    'setup_conflict',
                    PROMPT,
                    'Several onboarding questions have this title; keep one.',
                ),
            ]
        const options = prompts[0]?.options ?? []
        const changes = [
            ...teams
                .filter((team) => {
                    const option = options.find((o) => o.title === optionTitle(team))
                    return (
                        !option ||
                        option.role_ids.length > 0 ||
                        option.channel_ids.join() !== (s.channel(team.teamSlug)?.id ?? '')
                    )
                })
                .map((team) =>
                    this.change(
                        'set_onboarding_option',
                        optionTitle(team),
                        `"${PROMPT}" should offer ${team.name}`,
                        { team },
                    ),
                ),
            ...options
                .filter((o) => remove(o.title))
                .map((o) =>
                    this.change(
                        'remove_onboarding_option',
                        o.title,
                        `"${PROMPT}" offers "${o.title}", which has no team`,
                    ),
                ),
        ]
        return changes.length ? [...s.problems(PROMPT), ...changes] : []
    }

    /** A user's roles (all by default), and their place in every leads thread. */
    private async userChanges(
        s: Server,
        state: MembershipState,
        user: User,
        member?: Member,
        wanted = fullWanted(user, state.assignments, state.teams),
    ) {
        const found = member ?? (await this.resolve(s, user))
        const changes = this.roleChanges(s, user, found, wanted)
        if ('kind' in found) return changes
        for (const team of state.teams) {
            if (canAccessLeads(user, state.assignments, team))
                changes.push(...(await this.teamChanges(s, team, true)))
            changes.push(
                ...(await this.leadsChanges(s, state, team, {
                    id: found.user.id,
                    user,
                    relevant:
                        canAccessLeads(user, state.assignments, team) ||
                        execWanted(user).some(([name]) =>
                            found.roles.includes(s.role(name)?.id ?? ''),
                        ) ||
                        teamRoleNames(team.name).some((name) =>
                            found.roles.includes(s.role(name)?.id ?? ''),
                        ),
                })),
            )
        }
        return changes
    }

    /** One user's roles for one team, the shared ranks it affects, and the team's leads thread. */
    private async teamMemberChanges(s: Server, state: MembershipState, user: User, team: Team) {
        const hasLeads = state.users.some((u) => canAccessLeads(u, state.assignments, team))
        return [
            ...(await this.teamChanges(s, team, hasLeads)),
            ...this.roleChanges(s, user, await this.resolve(s, user), [
                ...teamWanted(user, state.assignments, team),
                ...rankWanted(user, state.assignments),
            ]),
            ...(await this.leadsChanges(s, state, team)),
        ]
    }

    private async execChanges({ s, state }: Loaded, user: User) {
        return this.userChanges(s, state, user, undefined, [
            ...execWanted(user),
            ...rankWanted(user, state.assignments),
        ])
    }

    /** What stops `todo` being applied in full: roles above the bot, onboarding, Discord's limits. */
    private async gate(s: Server, todo: NeededChange[]) {
        const count = (...k: string[]) => todo.filter((c) => k.includes(c.kind)).length
        const conflict = (target: string, reason: string) =>
            this.change('setup_conflict', target, reason)
        const problems = todo
            .filter((c) => ['add_role', 'remove_role', 'delete_role'].includes(c.kind))
            .flatMap((c) => {
                const role = s.role(c.target)
                return role && (!s.top || compareRoles(role, s.top) >= 0)
                    ? [
                          this.change(
                              'bot_setup',
                              role.name,
                              `Move the bot's role above "${role.name}" in Server Settings > Roles so it can manage it. Install link: ${installUrl(s.api.botId)}`,
                          ),
                      ]
                    : []
            })
        const { category } = s
        const inCategory = (id?: string | null) => !!category && id === category.id
        const limits: Array<[over: boolean, limit: string]> = [
            [s.roles.length + count('create_role') > 250, 'limit of 250 roles'],
            [
                s.channels.length + count('create_category', 'create_channel') > 500,
                'limit of 500 channels',
            ],
            [
                s.channels.filter((c) => inCategory(c.parent_id)).length +
                    count('create_channel') +
                    todo.filter(
                        (c) =>
                            c.kind === 'sync_channel' &&
                            !inCategory(s.channel(c.target)?.parent_id),
                    ).length >
                    50,
                `limit of 50 channels in "${CATEGORY}"`,
            ],
        ]
        if (count('create_leads_thread')) {
            limits.push([
                (await s.activeThreads()).length + count('create_leads_thread') > 1000,
                'limit of 1,000 active threads',
            ])
        }
        if (s.community && count('set_onboarding_option', 'delete_channel')) {
            const onboarding = await s.onboarding()
            const prompt = onboarding.prompts.find((p) => p.title === PROMPT)
            const titles = new Set(prompt?.options.map((o) => o.title))
            for (const c of todo) {
                if (c.kind === 'set_onboarding_option') titles.add(c.target)
                if (c.kind === 'remove_onboarding_option') titles.delete(c.target)
            }
            if (count('set_onboarding_option')) {
                limits.push(
                    [titles.size > 50, 'limit of 50 options per onboarding question'],
                    [
                        !prompt && onboarding.prompts.length >= 15,
                        'limit of 15 onboarding questions',
                    ],
                )
            }
            // A channel onboarding still points at can't be deleted.
            for (const c of todo.filter((c) => c.kind === 'delete_channel')) {
                const used =
                    onboarding.default_channel_ids.includes(c.target) ||
                    onboarding.prompts.some((p) =>
                        p.options.some(
                            (o) =>
                                o.channel_ids.includes(c.target) &&
                                !(p === prompt && !titles.has(o.title)),
                        ),
                    )
                if (used)
                    problems.push(
                        conflict(
                            c.target,
                            'Onboarding still uses this channel; select its remove_onboarding_option or take it out of onboarding first.',
                        ),
                    )
            }
        }
        return [
            ...problems,
            ...limits
                .filter(([over]) => over)
                .map(([, limit]) =>
                    conflict(limit, `This would go over Discord's ${limit}; make room first.`),
                ),
        ]
    }

    // ---------- Applying: writes only, after planning found nothing blocking ----------

    /** Applies `todo` in order; onboarding changes go together in one write. */
    private async apply(s: Server, todo: NeededChange[], failed?: FailedChange[]) {
        const steps: NeededChange[][] = []
        for (const c of this.orderFixes(todo)) {
            const last = steps.at(-1)
            if (last && isOnboarding(c) && isOnboarding(last[0])) last.push(c)
            else steps.push([c])
        }
        for (const [index, step] of steps.entries()) {
            try {
                await (isOnboarding(step[0]) ? this.editOnboarding(s, step) : this.fix(s, step[0]))
            } catch (e) {
                if (!failed) throw e // an action stops at its first failure
                const error = e instanceof Error ? e : new Error(String(e))
                failed.push(...step.map((change) => ({ change, error })))
                // Don't run dependants after a failed prerequisite (especially channel deletion
                // after removing its onboarding option failed).
                failed.push(
                    ...steps
                        .slice(index + 1)
                        .flat()
                        .map((change) => ({
                            change,
                            error: new Error(
                                'Not attempted because an earlier Discord write failed; sync before retrying.',
                            ),
                        })),
                )
                return
            }
        }
    }

    /** One read-modify-write of onboarding for all of `changes`. */
    private async editOnboarding(s: Server, changes: NeededChange[]) {
        const { prompts, default_channel_ids, enabled, mode } = await s.onboarding()
        // Discord replaces every question on a write, so send back the others as they are.
        const body: RESTAPIGuildOnboardingPrompt[] = prompts.map(({ options, ...p }) => ({
            ...p,
            options: options.map(({ emoji, ...o }) => ({
                ...o,
                emoji_id: emoji?.id ?? undefined,
                emoji_name: emoji?.name ?? undefined,
                emoji_animated: emoji?.animated,
            })),
        }))
        let ours = body.find((p) => p.title === PROMPT)
        if (!ours) {
            ours = {
                id: String((BigInt(Date.now()) - 1420070400000n) << 22n), // new snowflake-shaped id
                title: PROMPT,
                type: GuildOnboardingPromptType.MultipleChoice,
                single_select: false,
                required: false,
                in_onboarding: true,
                options: [],
            }
            body.push(ours)
        }
        for (const c of changes) {
            const option = ours.options.find((o) => o.title === c.target)
            ours.options = ours.options.filter((o) => o.title !== c.target)
            if (c.kind === 'set_onboarding_option') {
                const team = need(
                    (await this.load()).state.teams.find((t) => t.id === c.teamId),
                    'The team',
                )
                const channel = need(s.channel(team.teamSlug), `#${team.teamSlug}`)
                ours.options.push({
                    ...option,
                    title: c.target,
                    channel_ids: [channel.id],
                    role_ids: [],
                })
            }
        }
        s.setOnboarding(
            await this.api.putOnboarding(
                {
                    prompts: body.filter((p) => p !== ours || p.options.length > 0),
                    default_channel_ids,
                    enabled,
                    mode,
                },
                `Update "${PROMPT}"`,
            ),
        )
    }

    private async fix(s: Server, c: NeededChange) {
        const { slug, member } = this.context.get(c) ?? {}
        const team = (await this.load()).state.teams.find((t) => t.id === c.teamId)
        const { api } = this
        const thread = async () => {
            const found = await this.thread(s, need(slug, 'The channel'))
            if (!found || 'kind' in found)
                throw new ServiceError(
                    SERVICE,
                    'MISSING_ENTITY',
                    false,
                    `The leads thread of #${slug} isn't usable`,
                )
            if (found.thread_metadata?.archived) {
                await api.editChannel(found.id, { archived: false }, c.reason)
                found.thread_metadata.archived = false
            }
            return found
        }

        switch (c.kind) {
            case 'create_role':
                if (!s.role(c.target)) s.roles.push(await api.createRole(c.target, c.reason))
                return
            case 'create_category':
                if (!s.category) {
                    s.channels.push(
                        await api.createChannel(
                            { name: CATEGORY, type: ChannelType.GuildCategory },
                            c.reason,
                        ),
                    )
                }
                return
            case 'create_channel':
                // No overwrites of its own, so it follows the category's permissions.
                if (!s.channel(c.target)) {
                    s.channels.push(
                        await api.createChannel(
                            {
                                name: c.target,
                                type: ChannelType.GuildText,
                                parent_id: need(s.category, CATEGORY).id,
                                topic: `${need(team, 'The team').name}'s project channel`,
                            },
                            c.reason,
                        ),
                    )
                }
                return
            case 'sync_channel': {
                const channel = need(s.channel(c.target), `#${c.target}`)
                const category = need(s.category, CATEGORY)
                const permissions = category.permission_overwrites ?? []
                await api.editChannel(
                    channel.id,
                    { parent_id: category.id, permission_overwrites: permissions },
                    c.reason,
                )
                channel.parent_id = category.id
                channel.permission_overwrites = permissions
                return
            }
            case 'create_leads_thread':
                if (!(await this.thread(s, need(slug, 'The channel')))) {
                    const channel = need(s.channel(c.target), `#${c.target}`)
                    ;(await s.activeThreads()).push(
                        await api.createPrivateThread(channel.id, LEADS_THREAD, c.reason),
                    )
                }
                return
            case 'secure_leads_thread':
                await api.editChannel((await thread()).id, { invitable: false }, c.reason)
                return
            case 'add_role':
            case 'remove_role': {
                const role = need(s.role(c.target), `Role "${c.target}"`)
                const id = need(member, 'The member')
                if (c.kind === 'remove_role') await api.removeRole(id, role.id, c.reason)
                else if (!(await api.addRole(id, role.id, c.reason))) {
                    throw new ServiceError(
                        SERVICE,
                        'USER_NOT_IN_GUILD',
                        false,
                        `${id} left the server`,
                    )
                }
                return
            }
            case 'delete_role': {
                const role = s.role(c.target)
                if (role) {
                    await api.deleteRole(role.id, c.reason)
                    s.roles.splice(s.roles.indexOf(role), 1)
                }
                return
            }
            case 'add_leads_member':
            case 'remove_leads_member':
            case 'remove_orphan_leads_member': {
                const { id } = await thread()
                const userId =
                    c.kind === 'remove_orphan_leads_member' ? c.target.split('/')[1] : c.target
                const members = await s.threadMemberIds(id)
                if (c.kind !== 'add_leads_member') {
                    await api.removeThreadMember(id, userId)
                    members.delete(userId)
                } else if (await api.addThreadMember(id, userId)) members.add(userId)
                else
                    throw new ServiceError(
                        SERVICE,
                        'USER_NOT_IN_GUILD',
                        false,
                        `${c.target} left the server`,
                    )
                return
            }
            case 'delete_channel':
                await api.deleteChannel(c.target, c.reason)
                return
            default:
                throw new Error(`Unsupported change kind "${c.kind}"`)
        }
    }

    /**
     * Plans, then applies the kinds `by` applies only if nothing blocks them; the rest is reported.
     * A revocation never waits for something to be created: only setup problems stop it.
     */
    private async act(
        by: Applier,
        plan: (loaded: Loaded) => Promise<NeededChange[]>,
    ): Promise<ServiceResult> {
        const loaded = await this.load()
        if (loaded.problems.length) return { changes: loaded.problems, failed: true }
        const planned = this.dedupe(await plan(loaded))
        const changes =
            by === 'removals'
                ? planned.filter((c) => !(c.blocking && c.fixable)).map(joinLater)
                : planned
        const applies = (c: NeededChange) => !!infoOf(c.kind)?.by?.includes(by)
        const todo = changes.filter(applies)
        const blockers = [
            ...changes.filter((c) => c.blocking && !applies(c)),
            ...(await this.gate(loaded.s, todo)),
        ]
        if (blockers.length)
            return { changes: this.dedupe([...blockers, ...changes]), failed: true }
        await this.apply(loaded.s, todo)
        return { changes: changes.filter((c) => !applies(c)), failed: false }
    }

    /** Plans and reports, changing nothing. */
    private async report(
        plan: (loaded: Loaded) => Promise<NeededChange[]>,
    ): Promise<ServiceResult> {
        const loaded = await this.load()
        const changes = loaded.problems.length ? loaded.problems : await plan(loaded)
        return { changes: this.dedupe(changes).map(joinLater), failed: false }
    }

    // ---------- Actions ----------

    async onboardUser(user: User) {
        return this.act('members', async ({ s }) => {
            return this.roleChanges(s, user, await this.resolve(s, user), [[MEMBER_ROLE, true]])
        })
    }

    async addUserToTeam(user: User, team: Team, vertical: Vertical, isNewLead: boolean) {
        let newcomer: string | undefined
        const result = await this.act('members', async (loaded) => {
            const member = await this.resolve(loaded.s, user)
            if (!('kind' in member) && !member.roles.includes(loaded.s.role(team.name)?.id ?? '')) {
                newcomer = member.user.id
            }
            return this.teamMemberChanges(loaded.s, loaded.state, user, team)
        })
        const channel = newcomer && (await this.load()).s.channel(team.teamSlug)
        if (!result.failed && newcomer && channel) {
            // Cosmetic and after the fact: access is already in place, so this can't fail the action.
            await this.api
                .sendMessage(channel.id, {
                    content: `<@${newcomer}>`,
                    allowed_mentions: { users: [newcomer] },
                    embeds: [
                        {
                            title: `Welcome to ${team.name}!`,
                            description: `<@${newcomer}> just joined as a **${verticalLabel(vertical)} ${isNewLead ? 'Lead' : 'Fellow'}**. Say hi!`,
                            color: 0xbf5700, // burnt orange
                            timestamp: new Date().toISOString(),
                        },
                    ],
                })
                .catch((e) => console.warn(`Discord welcome in #${team.teamSlug} failed`, e))
        }
        return result
    }

    async removeUserFromTeam(user: User, team: Team) {
        return this.act('removals', ({ s, state }) => this.teamMemberChanges(s, state, user, team))
    }

    async deactivateUser(user: User) {
        return this.act('removals', ({ s, state }) => this.userChanges(s, state, user))
    }

    async updateUser(before: User, after: User) {
        if (before.discordId === after.discordId) return { changes: [], failed: false }
        return this.act('members', async ({ s, state }) => {
            const [old, next] = [await this.resolve(s, before), await this.resolve(s, after)]
            if ('kind' in next) return [next]
            if (!('kind' in old) && old.user.id === next.user.id) return [] // same account, renamed
            // The old account loses everything as if it had left; the new one gets everything.
            return [
                ...('kind' in old
                    ? []
                    : await this.userChanges(s, state, { ...before, status: 'inactive' }, old)),
                ...(await this.userChanges(s, state, after, next)),
            ]
        })
    }

    // D1 already holds the new exec role, so the plan drops whatever only the old one gave.
    async makeExec(user: User) {
        return this.act('members', (loaded) => this.execChanges(loaded, user))
    }

    async removeExec(user: User) {
        return this.act('removals', (loaded) => this.execChanges(loaded, user))
    }

    async createTeam(team: Team) {
        return this.act('entities', async ({ s, state }) =>
            [
                ...(await this.teamChanges(s, team, true)),
                ...(await this.leadsChanges(s, state, team)),
                ...(await this.onboardingChanges(s, [team], () => false)),
            ].map((c) =>
                // Never adopt a channel from elsewhere: moving it would also reset its permissions.
                c.kind === 'sync_channel' && s.channel(c.target)?.parent_id !== s.category?.id
                    ? this.change(
                          'setup_conflict',
                          c.target,
                          `#${c.target} already exists outside "${CATEGORY}"; move it there or rename the team.`,
                      )
                    : c,
            ),
        )
    }

    async deleteTeam(team: Team) {
        return this.act('removals', async ({ s, state }) => {
            const roles = teamRoleNames(team.name)
            const roleIds = new Set(roles.flatMap((name) => s.role(name)?.id ?? []))
            // D1 has no assignments for the team left, so its holders' shared ranks are recomputed.
            const ranks: NeededChange[] = []
            for (const user of state.users) {
                const member = await s.member(user.discordId)
                if (member?.roles.some((id) => roleIds.has(id)))
                    ranks.push(
                        ...this.roleChanges(s, user, member, rankWanted(user, state.assignments)),
                    )
            }
            const channel = s.channel(team.teamSlug)
            return [
                // Nobody leads the team any more, so everyone but the bot leaves the leads thread.
                ...(await this.leadsChanges(s, state, team)),
                ...ranks,
                ...s.problems(...roles),
                ...roles
                    .filter((name) => s.role(name))
                    .map((name) => this.change('delete_role', name, `${team.name} was deleted`)),
                ...(await this.onboardingChanges(s, [], (title) => title === optionTitle(team))),
                ...(channel && s.category && channel.parent_id === s.category.id
                    ? [
                          this.change(
                              'delete_channel',
                              channel.id,
                              `Optional: delete #${channel.name} and its leads thread, since ${team.name} was deleted.`,
                          ),
                      ]
                    : []),
            ]
        })
    }

    // ---------- Syncs: report only ----------

    async syncTeam(team: Team) {
        return this.report(async ({ s, state }) => {
            const changes = [
                ...(await this.teamChanges(s, team, true)),
                ...(await this.onboardingChanges(s, [team], () => false)),
                ...(await this.leadsChanges(s, state, team)),
            ]
            for (const user of state.users) {
                const onTeam = teamWanted(user, state.assignments, team)
                // Ranks only matter here for people on the team; syncUser covers everyone else.
                const ranks = onTeam.some(([, yes]) => yes)
                    ? rankWanted(user, state.assignments)
                    : []
                changes.push(
                    ...this.roleChanges(s, user, await this.resolve(s, user), [
                        ...onTeam,
                        ...ranks,
                    ]),
                )
            }
            return changes
        })
    }

    async syncUser(user: User) {
        return this.report(({ s, state }) => this.userChanges(s, state, user))
    }

    async syncService() {
        return this.report(async ({ s, state }) => {
            const slugs = new Set(state.teams.map((t) => t.teamSlug))
            const titles = new Set(state.teams.map(optionTitle))
            const teamNames = new Set(state.teams.map((t) => norm(t.name)))
            const currentRoles = new Set([
                ...sharedRoleNames.map(norm),
                ...state.teams.flatMap((t) => teamRoleNames(t.name).map(norm)),
            ])
            // Leftovers of deleted teams: "<Team> | <Vertical>" roles, and channels in the category.
            const orphanTeams = new Set(
                s.roles.flatMap((r) => {
                    const name = teamOfRole(r.name)
                    return name && !r.managed && !teamNames.has(norm(name)) ? [name] : []
                }),
            )
            const changes = [
                ...s.scoped,
                ...sharedRoleNames
                    .filter((name) => !s.role(name))
                    .map((name) =>
                        this.change('create_role', name, `Role "${name}" doesn't exist`),
                    ),
                ...(await this.onboardingChanges(s, state.teams, (title) => !titles.has(title))),
                ...[...orphanTeams].flatMap((name) =>
                    teamRoleNames(name)
                        .filter((role) => s.role(role) && !currentRoles.has(norm(role)))
                        .map((role) =>
                            this.change(
                                'delete_role',
                                role,
                                `Optional: "${role}" matches no team. Delete it only if it's a leftover.`,
                            ),
                        ),
                ),
                ...s.channels
                    .filter(
                        (c) =>
                            c.type === ChannelType.GuildText &&
                            !!s.category &&
                            c.parent_id === s.category.id &&
                            !slugs.has(c.name),
                    )
                    .map((c) =>
                        this.change(
                            'delete_channel',
                            c.id,
                            `Optional: #${c.name} is in "${CATEGORY}" but matches no team. Delete it (and its leads thread) only if it's a leftover.`,
                        ),
                    ),
            ]
            for (const channel of s.channels.filter(
                (c) =>
                    c.type === ChannelType.GuildText &&
                    s.category &&
                    c.parent_id === s.category.id &&
                    !slugs.has(c.name),
            )) {
                if (s.problems(channel.name).length) continue
                const thread = await this.thread(s, channel.name)
                if (!thread) continue
                if ('kind' in thread) {
                    changes.push(thread)
                    continue
                }
                for (const id of await s.threadMemberIds(thread.id)) {
                    if (id !== s.api.botId)
                        changes.push(
                            this.change(
                                'remove_orphan_leads_member',
                                `${thread.id}/${id}`,
                                `Should not be in orphan #${channel.name}'s leads thread`,
                                { slug: channel.name },
                            ),
                        )
                }
            }
            for (const team of state.teams)
                changes.push(
                    ...(await this.teamChanges(s, team, true)),
                    ...(await this.leadsChanges(s, state, team)),
                )
            for (const user of state.users) {
                changes.push(
                    ...this.roleChanges(
                        s,
                        user,
                        await this.resolve(s, user),
                        fullWanted(user, state.assignments, state.teams),
                    ),
                )
            }
            return changes
        })
    }

    // ---------- Fixing ----------

    override orderFixes(changes: NeededChange[]): NeededChange[] {
        return [...changes].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
    }

    /**
     * Applies changes a fresh sync still reports. Before writing anything it rejects stale or
     * duplicate selections, and returns as blocking any setup problem touching the selection,
     * Discord limit, or prerequisite the selection leaves out.
     */
    async autoFix(changes: NeededChange[]): Promise<FixServiceResult> {
        const ours = (c: NeededChange) => {
            const info = infoOf(c.kind)
            return c.service === SERVICE && c.fixable && !!info && !info.manual
        }
        const rejected = changes.filter((c) => !ours(c))
        const queue = changes.filter(ours)
        if (!queue.length) return { changes: [], failed: false, failedChanges: [], rejected }

        const { s, state, problems } = await this.load()
        if (problems.length)
            return { changes: problems, failed: true, failedChanges: [], rejected: changes }
        const audit = (await this.syncService()).changes

        const same = (a: NeededChange, b: NeededChange) =>
            a.kind === b.kind &&
            a.target === b.target &&
            a.teamId === b.teamId &&
            a.userId === b.userId
        const failedChanges: FailedChange[] = []
        const selected: NeededChange[] = []
        for (const c of queue) {
            const fresh = audit.find((a) => a.fixable && same(a, c))
            if (fresh && !selected.includes(fresh)) selected.push(fresh)
            else
                failedChanges.push({
                    change: c,
                    error: new Error(`Stale or duplicate change: ${c.kind} ${c.target}`),
                })
        }

        // Names the selection touches, which scoped setup problems are reported against.
        const touched = new Set(
            selected
                .flatMap((c) => {
                    const team = state.teams.find((t) => t.id === c.teamId)
                    const slug = this.context.get(c)?.slug
                    return [
                        c.target,
                        s.channels.find((ch) => ch.id === c.target)?.name ?? '',
                        ...(slug ? [slug, CATEGORY] : []),
                        ...(team ? teamRoleNames(team.name) : []),
                        ...(isOnboarding(c) ? [PROMPT] : []),
                    ]
                })
                .map(norm),
        )
        const blockers = this.dedupe([
            ...audit.filter((a) => a.blocking && !a.fixable && touched.has(norm(a.target))),
            ...selected.flatMap((c) =>
                audit.filter(
                    (a) =>
                        infoOf(c.kind)?.needs?.includes(a.kind) &&
                        !selected.includes(a) &&
                        (a.kind === 'create_role'
                            ? a.target === c.target
                            : a.kind === 'create_category' || a.teamId === c.teamId),
                ),
            ),
            ...(await this.gate(s, selected)),
        ])
        if (blockers.length)
            return {
                changes: blockers,
                failed: true,
                failedChanges,
                rejected: [...rejected, ...selected],
            }

        await this.apply(s, selected, failedChanges)
        return { changes: [], failed: failedChanges.length > 0, failedChanges, rejected }
    }
}
