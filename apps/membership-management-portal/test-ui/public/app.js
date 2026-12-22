const VERTICALS = ['product', 'technical', 'design']
const STATUSES = ['applicant', 'active', 'inactive', 'alum']
const SERVICES = ['github', 'discord', 'notion', 'linear']
const EXEC_ROLES = [
    'President',
    'Product Director',
    'SWE Director',
    'Communications Director',
    'Membership Director',
    'UX Design Director',
]
const DESTRUCTIVE = /^(remove_|demote_|delete_|archive_)/
const LHD_TEAMS = [
    'UT Registration Plus',
    'UT Dining',
    'UT Lectures Plus',
    'Help Me Bevo',
    'Longhorn Studies',
    'Longhorn Lifts',
    'Longhorn Loop',
    'Mobilize UT',
    'UT Marketplace',
    'Pet Bevo',
    'Internal Tooling',
    'LHD Website',
]

const data = { users: [], teams: [], assignments: [] }
let pool = [] // changes the last sync or action reported
let lastSync = null // re-run after fixes: D1 and the services, not this page, are the truth
let outcome = null
let busy = false
const selected = new Set()
const history = []
const view = { tab: 'people', query: '', status: 'all' }

// DOM

const el = (tag, props, ...kids) => {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(props ?? {})) {
        if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
        else if (key === 'class') node.className = value
        else if (value === true) node.setAttribute(key, '')
        else if (value !== false && value != null) node.setAttribute(key, value)
    }
    node.append(...kids.flat(Infinity).filter((kid) => kid != null && kid !== false))
    return node
}
const option = (value, label) => el('option', { value }, label ?? value)
const badge = (text, tone = '') => el('span', { class: `badge ${tone}` }, text)
/** A select whose current value is set after its options exist. */
const select = (props, options, value) => {
    const node = el('select', props, options)
    node.value = value
    return node
}

const keyOf = (c) =>
    JSON.stringify([c.service, c.kind, c.target, c.teamId ?? null, c.userId ?? null])
const userName = (id) => data.users.find((u) => u.id === id)?.name ?? id
const teamName = (id) => data.teams.find((t) => t.id === id)?.name ?? id

// Calls

async function call(path, body) {
    const response = await fetch(
        path,
        body && {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        },
    )
    const json = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(json.error?.message ?? `HTTP ${response.status}`)
    return json
}

async function loadState() {
    Object.assign(data, await call('/api/state'))
}

function setPool(changes) {
    pool = changes
    selected.clear()
    for (const change of changes)
        if (change.fixable && !DESTRUCTIVE.test(change.kind)) selected.add(keyOf(change))
}

// Click handlers don't await actions; the page re-renders when each finishes.
const run = (method, ...args) => void execute(method, args)

async function execute(method, args) {
    busy = true
    render()
    try {
        const result = await call('/api/rpc', { method, args })
        history.unshift({ at: new Date().toLocaleTimeString(), method, args, result })
        outcome = { method, args, result }

        if (method.startsWith('sync')) {
            lastSync = { method, args }
            setPool(result.changes ?? [])
        } else if (method === 'autoFix' && lastSync) {
            setPool((await call('/api/rpc', lastSync)).changes ?? [])
        } else if (method !== 'autoFix') {
            setPool(result.changes ?? [])
        }
        await loadState()
    } catch (error) {
        outcome = { method, args, error: error.message }
    } finally {
        busy = false
        render()
    }
}

async function createLhdTeams() {
    const missing = LHD_TEAMS.filter((name) => !data.teams.some((team) => team.name === name))
    if (!missing.length) return alert('All LHD teams already exist.')
    if (!confirm(`Create ${missing.length} teams in every service?\n\n${missing.join('\n')}`))
        return
    for (const name of missing) {
        await execute('createTeam', [name])
        if (outcome.error || Object.keys(outcome.result.failedServices).length) return
    }
}

function formDialog(title, fields, submit, onsubmit) {
    const dialog = el(
        'dialog',
        { onclose: () => dialog.remove() },
        el(
            'form',
            { method: 'dialog', onsubmit: (e) => onsubmit(new FormData(e.target)) },
            el('h2', {}, title),
            fields.map(([name, label, attrs]) =>
                el('label', {}, label, el('input', { name, ...attrs })),
            ),
            el(
                'div',
                { class: 'dialog-actions' },
                el(
                    'button',
                    { type: 'button', class: 'ghost', onclick: () => dialog.close() },
                    'Cancel',
                ),
                el('button', { class: 'primary' }, submit),
            ),
        ),
    )
    document.body.append(dialog)
    dialog.showModal()
}

function onboardDialog() {
    formDialog(
        'Add person',
        [
            ['name', 'Name', { required: true }],
            ['email', 'Email', { type: 'email', required: true }],
            ['github', 'GitHub login (optional)', {}],
            ['discord', 'Discord username', { required: true }],
        ],
        'Onboard',
        (form) =>
            run(
                'onboardUser',
                form.get('name'),
                form.get('email'),
                form.get('github') || null,
                form.get('discord'),
            ),
    )
}

function editDialog(user) {
    formDialog(
        `Edit ${user.name}`,
        [
            ['name', 'Name', { value: user.name, required: true }],
            ['email', 'Email', { value: user.email, type: 'email', required: true }],
            ['githubId', 'GitHub login (empty removes it)', { value: user.githubId ?? '' }],
            ['discordId', 'Discord username', { value: user.discordId, required: true }],
        ],
        'Save',
        (form) => {
            const edits = {}
            for (const name of ['name', 'email', 'discordId'])
                if (form.get(name) !== (user[name] ?? '')) edits[name] = form.get(name)
            if (form.get('githubId') !== (user.githubId ?? ''))
                edits.githubId = form.get('githubId') || null
            if (Object.keys(edits).length) run('updateUser', user.id, edits)
        },
    )
}

// Header

function toolbar() {
    return [
        el('button', { class: 'primary', onclick: () => run('syncAll') }, 'Sync everything'),
        select(
            { onchange: (e) => e.target.value && run('syncService', e.target.value) },
            [option('', 'Sync one service…'), SERVICES.map((s) => option(s))],
            '',
        ),
        el(
            'button',
            {
                class: 'ghost',
                onclick: async () => {
                    await loadState()
                    render()
                },
            },
            'Reload data',
        ),
    ]
}

// People

function personRow(user) {
    const active = user.status === 'active'
    const status = select(
        {
            class: `pill status-${user.status}`,
            title: 'Status',
            onchange: (e) => {
                const next = e.target.value
                if (
                    active &&
                    !confirm(
                        `Set ${user.name} to ${next}? This removes their teams and their GitHub, Discord and Notion access.`,
                    )
                ) {
                    e.target.value = user.status
                    return
                }
                run('setStatus', user.id, next)
            },
        },
        STATUSES.map((s) => option(s)),
        user.status,
    )
    const exec = select(
        {
            disabled: !active,
            title: active ? 'Exec role' : 'Only active members can be exec',
            onchange: (e) => {
                const role = e.target.value
                if (role) run('makeExec', user.id, role)
                else if (confirm(`Remove ${user.name}'s exec role and the access it gives?`))
                    run('removeExec', user.id)
                else e.target.value = user.execRole
            },
        },
        [option('', active ? 'Not exec' : '—'), EXEC_ROLES.map((r) => option(r))],
        user.execRole ?? '',
    )
    const teams = data.assignments
        .filter((a) => a.userId === user.id)
        .map((a) =>
            el(
                'span',
                { class: a.isLead ? 'chip lead' : 'chip', title: a.isLead ? 'Lead' : '' },
                `${teamName(a.teamId)} · ${a.vertical}`,
            ),
        )
    return el(
        'tr',
        { class: active ? '' : 'inactive' },
        el(
            'td',
            {},
            el('div', { class: 'name' }, user.name),
            el('div', { class: 'muted small' }, user.email),
        ),
        el(
            'td',
            { class: 'small' },
            el('div', {}, user.githubId ?? el('span', { class: 'warn' }, 'no GitHub')),
            el('div', { class: 'muted' }, user.discordId),
        ),
        el('td', {}, status),
        el('td', {}, exec),
        el(
            'td',
            {},
            teams.length
                ? el('div', { class: 'chips' }, teams)
                : el('span', { class: 'muted' }, '—'),
        ),
        el(
            'td',
            { class: 'actions' },
            el('button', { class: 'ghost', onclick: () => run('syncUser', user.id) }, 'Sync'),
            el(
                'button',
                { class: 'ghost', disabled: !active, onclick: () => editDialog(user) },
                'Edit',
            ),
        ),
    )
}

function peopleTable() {
    const query = view.query.trim().toLowerCase()
    const users = data.users.filter(
        (u) =>
            (view.status === 'all' || u.status === view.status) &&
            (!query || `${u.name} ${u.email}`.toLowerCase().includes(query)),
    )
    if (!users.length)
        return el(
            'div',
            { class: 'card empty' },
            data.users.length ? 'No one matches.' : 'No people yet.',
        )
    return el(
        'div',
        { class: 'card table-card' },
        el(
            'table',
            {},
            el(
                'thead',
                {},
                el(
                    'tr',
                    {},
                    ['Person', 'Accounts', 'Status', 'Exec', 'Teams', ''].map((h) =>
                        el('th', {}, h),
                    ),
                ),
            ),
            el('tbody', {}, users.map(personRow)),
        ),
    )
}

function peopleTab() {
    // Filtering replaces only the table, so the search box keeps focus.
    let table = peopleTable()
    const refresh = () => {
        const next = peopleTable()
        table.replaceWith(next)
        table = next
    }
    return el(
        'div',
        { class: 'stack' },
        el(
            'div',
            { class: 'toolbar' },
            el('input', {
                type: 'search',
                placeholder: 'Search name or email',
                value: view.query,
                oninput: (e) => {
                    view.query = e.target.value
                    refresh()
                },
            }),
            select(
                {
                    onchange: (e) => {
                        view.status = e.target.value
                        refresh()
                    },
                },
                [option('all', 'All statuses'), STATUSES.map((s) => option(s))],
                view.status,
            ),
            el('span', { class: 'spacer' }),
            el('button', { class: 'primary', onclick: onboardDialog }, 'Add person'),
        ),
        table,
    )
}

// Teams

function teamCard(team) {
    const rows = data.assignments.filter((a) => a.teamId === team.id)
    const members = Map.groupBy(rows, (a) => a.userId)
    const user = select(
        {},
        [
            option('', 'Add someone…'),
            data.users.filter((u) => u.status === 'active').map((u) => option(u.id, u.name)),
        ],
        '',
    )
    const vertical = select(
        {},
        VERTICALS.map((v) => option(v)),
        'technical',
    )
    const lead = el('input', { type: 'checkbox' })
    return el(
        'article',
        { class: 'card' },
        el(
            'div',
            { class: 'card-head' },
            el('div', {}, el('h3', {}, team.name), el('code', { class: 'muted' }, team.teamSlug)),
            el(
                'div',
                {},
                el('button', { class: 'ghost', onclick: () => run('syncTeam', team.id) }, 'Sync'),
                el(
                    'button',
                    {
                        class: 'ghost danger',
                        onclick: () =>
                            confirm(
                                `Delete ${team.name}? This removes its assignments, GitHub teams and Discord roles, archives its Notion teamspace, and schedules its Linear team and issues for deletion after 30 days.`,
                            ) && run('deleteTeam', team.id),
                    },
                    'Delete',
                ),
            ),
        ),
        members.size
            ? el(
                  'ul',
                  { class: 'members' },
                  [...members].map(([userId, assignments]) =>
                      el(
                          'li',
                          {},
                          el('span', { class: 'name' }, userName(userId)),
                          assignments.map((a) => badge(a.vertical, a.isLead ? 'ok' : '')),
                          assignments.some((a) => a.isLead) && badge('lead', 'ok'),
                          el(
                              'button',
                              {
                                  class: 'icon',
                                  title: `Remove ${userName(userId)} from ${team.name}`,
                                  onclick: () => run('removeUserFromTeam', userId, team.id),
                              },
                              '×',
                          ),
                      ),
                  ),
              )
            : el('p', { class: 'hint' }, 'No members yet.'),
        el(
            'div',
            { class: 'add-member' },
            user,
            vertical,
            el('label', { class: 'check' }, lead, 'Lead'),
            el(
                'button',
                {
                    onclick: () =>
                        user.value &&
                        run('addUserToTeam', user.value, team.id, vertical.value, lead.checked),
                },
                'Add',
            ),
        ),
    )
}

function teamsTab() {
    return el(
        'div',
        { class: 'stack' },
        el(
            'form',
            {
                class: 'toolbar',
                onsubmit: (e) => {
                    e.preventDefault()
                    run('createTeam', new FormData(e.target).get('name'))
                },
            },
            el('input', { name: 'name', placeholder: 'New team name', required: true }),
            el('button', { class: 'primary' }, 'Create team'),
            el('span', { class: 'spacer' }),
            el(
                'button',
                { type: 'button', class: 'ghost', onclick: () => void createLhdTeams() },
                'Create all LHD teams',
            ),
        ),
        data.teams.length
            ? el('div', { class: 'grid' }, data.teams.map(teamCard))
            : el('div', { class: 'card empty' }, 'No teams yet.'),
    )
}

// Log

function logTab() {
    if (!history.length) return el('div', { class: 'card empty' }, 'Nothing run yet.')
    return el(
        'div',
        { class: 'card' },
        history
            .slice(0, 20)
            .map((h) =>
                el(
                    'details',
                    {},
                    el(
                        'summary',
                        {},
                        el('span', { class: 'muted' }, h.at),
                        ' ',
                        el('code', {}, h.method),
                    ),
                    el('pre', {}, JSON.stringify(h.result, null, 2)),
                ),
            ),
    )
}

// Sidebar

const describe = (arg) =>
    typeof arg === 'string'
        ? (data.users.find((u) => u.id === arg)?.name ??
          data.teams.find((t) => t.id === arg)?.name ??
          arg)
        : Array.isArray(arg)
          ? `${arg.length} changes`
          : '…'

function resultCard() {
    const head = (title) => el('div', { class: 'card-head' }, el('h2', {}, title))
    if (!outcome)
        return el(
            'section',
            { class: 'card' },
            head('Last result'),
            el('p', { class: 'hint' }, 'Run a sync or an action; its result shows here.'),
        )

    const { method, args, result, error } = outcome
    const title = head(`${method}(${args.map(describe).join(', ')})`)
    if (error) return el('section', { class: 'card' }, title, el('p', { class: 'bad' }, error))

    const failed = result.failedServices ?? {}
    const changes = result.changes ?? []
    // Every service either finished, or didn't: blocked by needed changes, or an error.
    const service = (name) => {
        const mine = changes.filter((c) => c.service === name)
        const blocking = mine.filter((c) => c.blocking).length
        const err = failed[name]
        const [tone, text] = !(name in failed)
            ? ['ok', mine.length ? `finished · ${mine.length} follow-up change(s)` : 'finished']
            : err
              ? ['bad', `error · ${err.code ?? err.name}: ${err.message}`]
              : blocking
                ? ['warn', `blocked by ${blocking} needed change(s) · nothing changed`]
                : ['bad', 'some changes failed']
        return el(
            'li',
            { class: tone },
            el('span', { class: 'dot' }),
            el('strong', {}, name),
            el('span', { class: 'detail' }, text),
        )
    }
    const list = (heading, tone, items) =>
        items.length > 0 &&
        el(
            'div',
            { class: 'subsection' },
            el('h3', { class: tone }, heading),
            el('ul', { class: 'small' }, items),
        )

    const deferred = method === 'autoFix' ? changes.filter((c) => c.fixable) : []
    return el(
        'section',
        { class: 'card' },
        title,
        result.userId && el('p', { class: 'hint' }, 'Created user ', el('code', {}, result.userId)),
        el(
            'ul',
            { class: 'services' },
            [...(result.completedServices ?? []), ...Object.keys(failed)].map(service),
        ),
        list(
            'Failed changes',
            'bad',
            (result.failedChanges ?? []).map((f) =>
                el(
                    'li',
                    {},
                    el('code', {}, f.change.kind),
                    ` ${f.change.target}: ${f.error.message}`,
                ),
            ),
        ),
        list(
            'Not attempted',
            'warn',
            (result.rejected ?? []).map((c) =>
                el('li', {}, el('code', {}, c.kind), ` ${c.target}: ${c.reason}`),
            ),
        ),
        deferred.length > 0 &&
            el(
                'div',
                { class: 'subsection' },
                el('h3', { class: 'warn' }, `Deferred (${deferred.length})`),
                el('p', { class: 'hint' }, 'Over the 50-change cap or the request budget.'),
                el(
                    'button',
                    { class: 'apply', onclick: () => run('autoFix', deferred) },
                    'Resubmit deferred',
                ),
            ),
    )
}

function changeItem(change) {
    const key = keyOf(change)
    const who = [change.userId && userName(change.userId), change.teamId && teamName(change.teamId)]
        .filter(Boolean)
        .join(' · ')
    return el(
        'label',
        { class: change.fixable ? 'change' : 'change manual' },
        el('input', {
            type: 'checkbox',
            disabled: !change.fixable,
            checked: selected.has(key),
            onchange: (e) => {
                if (e.target.checked) selected.add(key)
                else selected.delete(key)
                render()
            },
        }),
        el(
            'div',
            {},
            el(
                'div',
                { class: 'change-head' },
                el('code', {}, change.kind),
                change.blocking && badge('blocking', 'warn'),
                !change.fixable && badge('needs a person'),
                DESTRUCTIVE.test(change.kind) && badge('removes', 'bad'),
            ),
            el(
                'div',
                { class: 'change-target' },
                change.target,
                who && el('span', { class: 'muted' }, ` · ${who}`),
            ),
            el('div', { class: 'muted small' }, change.reason),
        ),
    )
}

function pendingCard() {
    const head = el(
        'div',
        { class: 'card-head' },
        el('h2', {}, 'Pending changes', el('span', { class: 'count' }, pool.length)),
    )
    if (!pool.length)
        return el(
            'section',
            { class: 'card' },
            head,
            el('p', { class: 'hint' }, 'Nothing reported. Run a sync.'),
        )

    const pick = (keep) => () => {
        selected.clear()
        pool.filter((c) => c.fixable && keep(c)).forEach((c) => selected.add(keyOf(c)))
        render()
    }
    const apply = () => {
        const changes = pool.filter((c) => selected.has(keyOf(c)))
        const risky = changes.filter((c) => DESTRUCTIVE.test(c.kind))
        const note = risky.length
            ? `\n\nThese remove access or teams:\n${risky.map((c) => `- ${c.kind} ${c.target}`).join('\n')}`
            : ''
        if (changes.length && confirm(`Apply ${changes.length} change(s)?${note}`))
            run('autoFix', changes)
    }
    const services = [...new Set(pool.map((c) => c.service))]
    return el(
        'section',
        { class: 'card' },
        head,
        el(
            'div',
            { class: 'toolbar small muted' },
            'Select',
            el(
                'button',
                { class: 'link', onclick: pick((c) => !DESTRUCTIVE.test(c.kind)) },
                'safe',
            ),
            el('button', { class: 'link', onclick: pick(() => true) }, 'all'),
            el('button', { class: 'link', onclick: pick(() => false) }, 'none'),
        ),
        services.map((service) => {
            const changes = pool.filter((c) => c.service === service)
            return el(
                'div',
                { class: 'group' },
                el('div', { class: 'group-title' }, `${service} · ${changes.length}`),
                changes.map(changeItem),
            )
        }),
        el(
            'button',
            { class: 'primary apply', disabled: !selected.size, onclick: apply },
            `Apply ${selected.size} selected`,
        ),
        el('p', { class: 'hint' }, 'Removals start unselected. Up to 50 are applied per run.'),
    )
}

// Page

function render() {
    document.querySelector('#busy').hidden = !busy
    const bar = document.querySelector('#toolbar')
    bar.replaceChildren(...toolbar())
    bar.toggleAttribute('inert', busy)

    const tabs = [
        ['people', 'People', data.users.length, peopleTab],
        ['teams', 'Teams', data.teams.length, teamsTab],
        ['log', 'Log', history.length, logTab],
    ]
    const app = document.querySelector('#app')
    app.replaceChildren(
        el(
            'div',
            { class: 'stack' },
            el(
                'nav',
                { class: 'tabs' },
                tabs.map(([id, label, count]) =>
                    el(
                        'button',
                        {
                            class: view.tab === id ? 'tab active' : 'tab',
                            onclick: () => {
                                view.tab = id
                                render()
                            },
                        },
                        label,
                        el('span', { class: 'count' }, count),
                    ),
                ),
            ),
            tabs.find(([id]) => id === view.tab)[3](),
        ),
        el('aside', { class: 'side' }, resultCard(), pendingCard()),
    )
    app.toggleAttribute('inert', busy)
}

void loadState()
    .catch((error) => (outcome = { method: 'load', args: [], error: error.message }))
    .finally(render)
