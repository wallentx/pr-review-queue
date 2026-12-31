import { expect, mock, test } from 'claude-code/testing'
import type { Mounted } from 'claude-code/testing'

const QUEUE_VIEW = {
  plugin: 'pr-review-queue',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 12,
    bodyColumns: 50,
    scroll: { offset: 0, bodyRows: 12 },
    view: {},
  },
} as const

const QUEUE = JSON.stringify({
  scope: { owners: [], query: 'review-requested:@me' },
  summary: { total: 2, new: 1, re_review: 1 },
  sources: { search: { status: 'ok' } },
  complete: true,
  items: [
    { repo: 'example/infra_config', number: 207, title: 'Add a DNS check that is long enough to need cutting short', kind: 'new' },
    { repo: { full_name: 'example/storefront-api' }, number: 31, title: 'Fix login', kind: 're_review' },
  ],
})

/** No pull requests of my own: what gh answers the My PRs search with unless a test says otherwise. */
const NO_MINE = JSON.stringify({ data: { search: { issueCount: 0, nodes: [] } } })

/** A process.run answer: AID.review-queue's JSON, or for a gh call the My PRs search's. */
function outputFor(argv: readonly string[], stdout: string, mineOut = NO_MINE) {
  const out = argv[0] === 'gh' ? mineOut : stdout
  return { value: { exitCode: 0, stdout: out, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
}

/** Records the AID.review-queue runs a test counts, leaving out the My PRs search and dry runs, which contact no one. */
function recordAid(ran: string[][], argv: readonly string[]): void {
  if (argv[0] !== 'gh' && !argv.includes('--dry-run')) ran.push([...argv])
}

type Body = Extract<Parameters<typeof test>[1], (...args: any[]) => unknown>
type On = Parameters<Body>[1]

/** Runs `/pr-queue <args>`. The test fills only the fields the mod reads; the engine fills the rest in a session. */
const queueSwitch = ($: Parameters<Body>[0], args: string) =>
  $.command.run({ command: 'pr-queue', args } as Parameters<typeof $.command.run>[0])

const CACHE = '/home/me/.cache/pr-review-queue'

/** An in-memory file system and clock standing in for the shared cache file. */
function sharedCache(
  on: On,
  files: Map<string, string> = new Map(),
  clock = { now: 1_000_000 },
  isWritable = true,
  env: Record<string, string> = {},
  store: Map<string, unknown> = new Map(),
) {
  // The session registers the tool that offers choice buttons.
  on('tool.register', () => ({ value: { tool: 'mcp__pr-review-queue__offer_choices' } }))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => (store.set(e.key, e.value), { value: undefined }))
  on('env.get', (_, e) => ({ value: { HOME: '/home/me', ...env }[e.name] }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => {
    const text = files.get(e.path)
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  // A file's version follows its text, so a change a test makes to the map counts as another writer's.
  const texts: string[] = []
  const versionOf = (path: string) => {
    const text = files.get(path)
    if (text === undefined) return 0
    if (!texts.includes(text)) texts.push(text)
    return texts.indexOf(text) + 1
  }
  on('fs.stat', (_, e) => {
    const version = versionOf(e.path)
    if (version === 0) throw new Error('ENOENT')
    return { value: { kind: 'file', size: 1, mtimeMs: 1, isLink: false, realPath: e.path, version } }
  })
  on('fs.write', (_, e) => {
    if (!isWritable) throw new Error('EACCES')
    if (e.ifVersion !== undefined && e.ifVersion !== versionOf(e.path)) return { value: { isSet: false, version: versionOf(e.path) } }
    files.set(e.path, e.text)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: versionOf(e.path) } }
  })
  on('clock.now', () => ({ value: clock.now }))
  on('clock.sleep', () => ({ value: undefined }))
  return files
}

/** The one shared file a test wrote for a list, parsed. */
function onlyFile(files: Map<string, string>, list = 'reviews'): any {
  const paths = [...files.keys()].filter(path => path.startsWith(`${CACHE}/${list}-`))
  expect(paths.length).toBe(1)
  return JSON.parse(files.get(paths[0]!)!)
}

/** Lets the check the command started run to its end; each engine call takes several microtasks. */
/** Each line of the drawing as its text, so a test sees which plain spaces sit between the parts. */
async function linesOf(ui: { drawn: () => Promise<unknown> }): Promise<string[]> {
  const textOf = (node: any): string =>
    typeof node === 'string' ? node : Array.isArray(node?.children) ? node.children.map(textOf).join('') : ''
  const root = (await ui.drawn()) as any
  return (root?.children ?? []).map(textOf)
}

const settle = async () => {
  for (let i = 0; i < 5000; i++) await Promise.resolve()
}

const A = 'pr-example/infra_config#207'
const B = 'pr-example/storefront-api#31'

/** Sets up a session with the queue on and the review command, a subagent and a turn's end answered. */
async function reviewSession(
  $: Parameters<Body>[0],
  on: On,
  // A queue check reads the agent list, which holds a spawned reviewer until it ends.
  agentList: { id: string; status: string }[] = [{ id: 'agent-1', status: 'running' }],
) {
  const started: string[] = []
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  sharedCache(on)
  on('process.run', (_, e) => outputFor(e.argv, QUEUE))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('agent.list', () => ({ value: agentList as never }))
  on('command.run', { command: 'pr-review-queue:review' }, (_, e) => {
    started.push(e.args)
    return { text: '' }
  })
  on('agent.spawn', () => ({ model: 'sonnet', agentId: 'agent-1' }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  await ui.press({ key: 'toggle' })
  return { ui, started }
}

// The test fills only the fields the mod reads; the engine fills the rest in a session.
const spawn = ($: Parameters<Body>[0]) =>
  $.agent.spawn({ prompt: 'Review PR: example/infra_config#207 read-only.' } as Parameters<typeof $.agent.spawn>[0])
const turnStart = ($: Parameters<Body>[0], turnId: string, text: string) =>
  $.turn.start({ turnId, text } as Parameters<typeof $.turn.start>[0])
const turnEnd = ($: Parameters<Body>[0], reason: string, ids: { turnId: string; agentId?: string }) =>
  $.turn.complete({ reason, durationMs: 1, ...ids } as Parameters<typeof $.turn.complete>[0])

/** The color and glyph of the first row's dot. */
async function dotOf(ui: Pick<Mounted, 'find'>) {
  await settle()
  const marker = await ui.find({ type: 'Text', text: /^[○●✓]$/ })
  if (!marker) throw new Error('Missing review status marker')
  return { glyph: marker.text, color: marker.props.color }
}

test('a review goes gray, yellow, pulsing, green, then posted with a check that stays listed', async ($, on) => {
  const { ui, started } = await reviewSession($, on)
  expect(await dotOf(ui)).toEqual({ glyph: '○', color: 'inactive' })

  // A press runs the command and turns the dot yellow until a subagent takes the review.
  await ui.press({ key: A })
  expect(started).toEqual(['example/infra_config#207'])
  expect(await dotOf(ui)).toEqual({ glyph: '○', color: 'warning' })

  // The subagent that names the PR makes the dot a pulsing filled circle.
  await spawn($)
  const running = await dotOf(ui)
  expect(running.glyph).toBe('●')
  expect(running.color).toMatch(/^#[0-9a-f]{6}$/)

  // Its turn ending with an answer turns the dot green.
  await turnEnd($, 'answer', { turnId: 't1', agentId: 'agent-1' })
  expect(await dotOf(ui)).toEqual({ glyph: '●', color: 'success' })

  // A posted review keeps its check mark and becomes read-only.
  await $.tool.call({ tool: 'Bash', command: 'gh pr review 207 --repo example/infra_config --approve --body-file /tmp/x.md' })
  expect(await ui.find({ type: 'Button', key: A })).toBeFalsy()
  expect(await dotOf(ui)).toEqual({ glyph: '✓', color: 'suggestion' })
  expect((await ui.find({ type: 'Text', text: /Reviews waiting: 1/ }))?.text).toBeTruthy()
  await ui.unmount()
})

test('stopping the reviewer turns the dot gray, and the row can be picked again', async ($, on) => {
  const { ui, started } = await reviewSession($, on)
  await ui.press({ key: A })
  await spawn($)
  await turnEnd($, 'aborted', { turnId: 't1', agentId: 'agent-1' })
  expect(await dotOf(ui)).toEqual({ glyph: '○', color: 'inactive' })
  await ui.press({ key: A })
  expect(started).toHaveLength(2)
  await ui.unmount()
})

test('stopping the command before a subagent starts turns the dot gray', async ($, on) => {
  const { ui } = await reviewSession($, on)
  await ui.press({ key: A })
  // Another main turn ending does not settle it; only the turn that names the PR does.
  await turnEnd($, 'aborted', { turnId: 'other' })
  expect(await dotOf(ui)).toEqual({ glyph: '○', color: 'warning' })
  await turnStart($, 'm1', 'Review pull request example/infra_config#207.')
  await turnEnd($, 'aborted', { turnId: 'm1' })
  expect(await dotOf(ui)).toEqual({ glyph: '○', color: 'inactive' })
  await ui.unmount()
})

test('a review the main conversation finished without a subagent turns green', async ($, on) => {
  const { ui } = await reviewSession($, on)
  await ui.press({ key: A })
  await turnStart($, 'm1', 'Review pull request example/infra_config#207.')
  await turnEnd($, 'answer', { turnId: 'm1' })
  expect(await dotOf(ui)).toEqual({ glyph: '●', color: 'success' })
  await ui.unmount()
})

test('a failed reviewer turns the dot red, and the row can be picked again', async ($, on) => {
  const { ui, started } = await reviewSession($, on)
  await ui.press({ key: A })
  await spawn($)
  await turnEnd($, 'error', { turnId: 't1', agentId: 'agent-1' })
  expect(await dotOf(ui)).toEqual({ glyph: '●', color: 'error' })
  await ui.press({ key: A })
  expect(started).toHaveLength(2)
  await ui.unmount()
})

test('a reviewer the agent list shows as killed turns the dot gray on the next check', async ($, on) => {
  const agentList = [{ id: 'agent-1', status: 'running' }]
  const { ui } = await reviewSession($, on, agentList)
  await ui.press({ key: A })
  await spawn($)
  expect((await dotOf(ui)).glyph).toBe('●')
  agentList[0]!.status = 'killed'
  await queueSwitch($, 'off')
  await queueSwitch($, 'on')
  await settle()
  await ui.press({ key: 'toggle' })
  expect(await dotOf(ui)).toEqual({ glyph: '○', color: 'inactive' })
  await ui.unmount()
})

test('a disabled queue draws nothing of its own', async ($, on) => {
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('store.get', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

const EMPTY = JSON.stringify({ scope: { owners: [], query: 'review-requested:@me' }, summary: { total: 0 }, sources: { search: { status: 'ok' } }, complete: true, items: [] })

for (const [name, options, argv] of [
  ['the defaults find AID.review-queue on PATH and let it infer the owner', {}, ['AID.review-queue', '--json']],
  [
    'the options set the executable, owner and workspace',
    { aidPath: '/opt/aid/AID.review-queue', owner: 'acme', workspace: '/home/me/src' },
    ['/opt/aid/AID.review-queue', '--json', '--owner', 'acme', '--workspace', '/home/me/src'],
  ],
] as const) {
  test(name, { options }, async ($, on) => {
    const ran: string[][] = []
    on('command.register', () => ({ value: { command: 'pr-queue' } }))
    on('clock.every', () => ({ value: undefined }))
    sharedCache(on)
    on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, EMPTY)))
    on('session.start', (_, e) => ({ cwd: e.cwd }))

    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await queueSwitch($, 'on')
    await settle()
    expect(ran.length).toBeGreaterThan(0)
    for (const one of ran) expect(one).toEqual([...argv])
  })
}

test('the row says the queue is checking until its first result arrives', async ($, on) => {
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  const files = sharedCache(on)
  on('process.run', (_, e) => outputFor(e.argv, EMPTY))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // Learn the file's name from a first fetch, then hand the claim to another session, so no result arrives.
  await queueSwitch($, 'on')
  await settle()
  const path = [...files.keys()][0]!
  files.set(path, JSON.stringify({ claimedBy: 'other-session', claimedAt: 1_000_000 }))
  await queueSwitch($, 'off')
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Checking for reviews/ }))?.text).toBeTruthy()
  await ui.unmount()
})

test('an empty queue draws a zero count without a list toggle', async ($, on) => {
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  sharedCache(on)
  on('process.run', (_, e) => outputFor(e.argv, EMPTY))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Reviews waiting: 0/ }))?.text).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'toggle' })).toBeFalsy()
  await ui.unmount()
})

test('a new session starts off even when an older version stored the queue as on', async ($, on) => {
  const ran: string[][] = []
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  sharedCache(on, new Map(), { now: 1_000_000 }, true, {}, new Map([['isEnabled', true]]))
  on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, EMPTY)))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await settle()
  expect(ran).toEqual([])
})

test('a session shows a fresh result another session fetched, without running AID.review-queue', async ($, on) => {
  const ran: string[][] = []
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  const files = sharedCache(on)
  on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, QUEUE)))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  // A first session fetches and writes the shared file.
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  expect(ran.length).toBe(1)
  const shared = onlyFile(files)
  expect(shared.result.total).toBe(2)
  expect(shared.claimedBy).toBeUndefined()

  // Turning the queue off and on again within the refresh interval reuses that file.
  await queueSwitch($, 'off')
  await queueSwitch($, 'on')
  await settle()
  expect(ran.length).toBe(1)
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Reviews waiting: 2/ }))?.text).toBeTruthy()
  await ui.unmount()
})

test('a session waits while another session holds the claim to fetch', async ($, on) => {
  const ran: string[][] = []
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  const files = sharedCache(on)
  on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, QUEUE)))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // Learn the file's name from a first fetch, then hand the claim to another session.
  await queueSwitch($, 'on')
  await settle()
  const path = [...files.keys()][0]!
  files.set(path, JSON.stringify({ claimedBy: 'other-session', claimedAt: 1_000_000 }))
  await queueSwitch($, 'off')
  await queueSwitch($, 'on')
  await settle()
  expect(ran.length).toBe(1)
  expect(onlyFile(files).claimedBy).toBe('other-session')
})

test('a session takes over a claim older than the fetch timeout', async ($, on) => {
  const ran: string[][] = []
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  const files = sharedCache(on)
  on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, QUEUE)))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const path = [...files.keys()][0]!
  files.set(path, JSON.stringify({ claimedBy: 'gone-session', claimedAt: 1_000_000 - 151_000 }))
  await queueSwitch($, 'off')
  await queueSwitch($, 'on')
  await settle()
  expect(ran.length).toBe(2)
  expect(onlyFile(files).result.total).toBe(2)
})

test('a cache directory that cannot be written leaves the session checking on its own', async ($, on) => {
  const ran: string[][] = []
  const toasts: string[] = []
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', (_, e) => (toasts.push(String(e.text)), { value: undefined }))
  sharedCache(on, new Map(), { now: 1_000_000 }, false)
  on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, QUEUE)))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  expect(ran.length).toBe(1)
  expect(toasts.some(text => text.includes('shared cache'))).toBe(true)
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Reviews waiting: 2/ }))?.text).toBeTruthy()
  await ui.unmount()
})

test('a shared file left truncated is written over after a minute', async ($, on) => {
  const ran: string[][] = []
  const clock = { now: 1_000_000 }
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  const files = sharedCache(on, new Map(), clock)
  on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, QUEUE)))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // Learn the file's name from a first fetch, then truncate the file.
  await queueSwitch($, 'on')
  await settle()
  const path = [...files.keys()][0]!
  files.set(path, '{"fetch')
  clock.now += 6 * 60_000
  await queueSwitch($, 'off')
  await queueSwitch($, 'on')
  await settle()
  expect(ran.length).toBe(1)

  clock.now += 61_000
  await queueSwitch($, 'off')
  await queueSwitch($, 'on')
  await settle()
  expect(ran.length).toBe(2)
  expect(onlyFile(files).result.total).toBe(2)
})

test('sessions signed in to GitHub differently keep separate results', async ($, on) => {
  const ran: string[][] = []
  const env: Record<string, string> = { GH_TOKEN: 'first-account' }
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  const files = sharedCache(on, new Map(), { now: 1_000_000 }, true, env)
  on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, QUEUE)))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()

  // The same mod started again under another token picks another file and fetches its own result.
  env.GH_TOKEN = 'second-account'
  await queueSwitch($, 'off')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  expect(ran.length).toBe(2)
  expect([...files.keys()].filter(path => path.startsWith(`${CACHE}/reviews-`))).toHaveLength(2)
  for (const text of files.values()) expect(text.includes('account')).toBe(false)
})

test('the sidebar eyes toggle visibility in place and hidden rows disappear when the controls close', async ($, on) => {
  const store = new Map<string, unknown>()
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  sharedCache(on, new Map(), { now: 1_000_000 }, true, {}, store)
  on('process.run', (_, e) => outputFor(e.argv, QUEUE))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  const eyeA = 'visibility-example/infra_config#207'
  const eyeB = 'visibility-example/storefront-api#31'
  expect((await ui.find({ type: 'Text', text: '' }))?.props?.bold).toBe(true)
  expect(await ui.find({ type: 'Text', text: '▶' })).toBeTruthy()
  await ui.press({ key: 'edit' })
  expect((await ui.find({ type: 'Text', text: '' }))?.props?.bold).toBe(true)
  expect(await ui.find({ type: 'Text', text: '▼' })).toBeTruthy()
  expect(await ui.findAll({ type: 'Text', text: '' })).toHaveLength(2)
  expect((await ui.find({ type: 'Button', key: eyeA }))?.props?.label).toBe('Hide example/infra_config#207')

  // A hidden row stays in its original position and its eye remains clickable.
  await ui.press({ key: eyeA })
  let lines = await linesOf(ui)
  expect(lines[0]).toStartWith(' [Repo] [Org] [All] Reviews waiting: 1')
  expect(lines[1]).toStartWith(' ○ example/infra_config#207 ')
  expect(lines[2]).toStartWith(' ○ example/storefront-api#31 ')
  const eyes = await ui.findAll({ type: 'Text', text: /^[]$/ })
  expect(eyes).toHaveLength(2)
  for (const eye of eyes) expect(eye.props?.bold).toBeFalsy()
  expect((await ui.find({ type: 'Text', text: /○ example\/infra_config#207/ }))?.props).toMatchObject({ color: 'inactive', strikethrough: true })
  expect((await ui.find({ type: 'Button', key: eyeA }))?.props?.label).toBe('Show example/infra_config#207')
  expect(await ui.find({ type: 'Button', key: A })).toBeFalsy()
  expect((store.get('hiddenRefs') as { ref: string }[]).map(entry => entry.ref)).toEqual(['example/infra_config#207'])

  await ui.press({ key: eyeA })
  expect(await ui.find({ type: 'Button', key: A })).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: 'infra_config' }))?.props?.color).toBe('claude')
  expect(await ui.find({ type: 'Text', text: /○ example\/infra_config#207/ })).toBeFalsy()
  expect(await ui.findAll({ type: 'Text', text: '' })).toHaveLength(2)
  expect(store.get('hiddenRefs')).toEqual([])

  await ui.press({ key: eyeA })
  await ui.press({ key: 'edit' })
  lines = await linesOf(ui)
  expect(lines[0]).toStartWith(' Reviews waiting: 1')
  expect(lines).toHaveLength(3)
  expect(lines[1]).toStartWith('○ example/storefront-api#31 ')
  expect(lines[2]).toBe(' My PRs: 0')
  expect(await ui.find({ type: 'Button', key: eyeB })).toBeFalsy()

  await ui.press({ key: 'edit' })
  expect((await linesOf(ui))[1]).toStartWith(' ○ example/infra_config#207 ')
  await ui.press({ key: eyeA })
  await ui.press({ key: 'edit' })
  lines = await linesOf(ui)
  expect(lines[0]).toStartWith(' Reviews waiting: 2')
  expect(lines[1]).toStartWith('○ example/infra_config#207 ')
  await ui.unmount()
})

test('a hidden pull request that stops waiting for review is forgotten', async ($, on) => {
  // Bare refs were stored before queries were recorded, so any session's complete check may forget them.
  const store = new Map<string, unknown>([['hiddenRefs', ['example/infra_config#207', 'acme/gone#9']]])
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  sharedCache(on, new Map(), { now: 1_000_000 }, true, {}, store)
  on('process.run', (_, e) => outputFor(e.argv, QUEUE))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  expect((store.get('hiddenRefs') as { ref: string }[]).map(entry => entry.ref)).toEqual(['example/infra_config#207'])
})

test('a queue whose every pull request is hidden still draws its line', async ($, on) => {
  const store = new Map<string, unknown>([['hiddenRefs', ['example/infra_config#207', 'example/storefront-api#31']]])
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  sharedCache(on, new Map(), { now: 1_000_000 }, true, {}, store)
  on('process.run', (_, e) => outputFor(e.argv, QUEUE))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Reviews waiting: 0/ }))?.text).toBeTruthy()
  await ui.press({ key: 'edit' })
  expect(await ui.findAll({ type: 'Text', text: '' })).toHaveLength(2)
  await ui.press({ key: 'visibility-example/infra_config#207' })
  expect(await ui.find({ type: 'Button', key: A })).toBeTruthy()
  await ui.unmount()
})

test('unhide with a pull request shows only that one again', async ($, on) => {
  const store = new Map<string, unknown>([['hiddenRefs', ['example/infra_config#207', 'example/storefront-api#31']]])
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  sharedCache(on, new Map(), { now: 1_000_000 }, true, {}, store)
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const answer = (await queueSwitch($, 'unhide example/storefront-api#31')) as { text: string }
  expect(answer.text).toBe('1 hidden pull request is shown again.')
  expect((store.get('hiddenRefs') as { ref: string }[]).map(entry => entry.ref)).toEqual(['example/infra_config#207'])
})

test('a gh api POST to a pull request reviews endpoint counts as a posted review', async ($, on) => {
  const { ui } = await reviewSession($, on)
  // Reading reviews, or replying under a review's comments, posts nothing.
  await $.tool.call({ tool: 'Bash', command: 'gh api repos/example/infra_config/pulls/207/reviews --jq .[].state' })
  await $.tool.call({ tool: 'Bash', command: 'gh api -X POST repos/example/infra_config/pulls/207/reviews/9/events -f event=APPROVE' })
  expect((await dotOf(ui)).glyph).toBe('○')
  await $.tool.call({
    tool: 'Bash',
    command: 'head=$(gh pr view 207 --json headRefOid -q .headRefOid) && gh api -X POST repos/example/infra_config/pulls/207/reviews --input /tmp/review.json',
  })
  expect(await dotOf(ui)).toEqual({ glyph: '✓', color: 'suggestion' })
  await ui.unmount()
})

const OFFER = 'mcp__pr-review-queue__offer_choices'
const offer = ($: Parameters<Body>[0], ref: string, choices: { glyph: string; action: string }[]) =>
  $.tool.call({ tool: OFFER, ref, choices } as unknown as Parameters<typeof $.tool.call>[0])

const APPROVE = { glyph: '✓', action: 'Approve example/infra_config#207 with no comments.' }
const NITS = { glyph: '✓🗩', action: 'Approve example/infra_config#207 and post the two nits as comments.' }
const BLOCK = { glyph: '⊘', action: 'Request changes on example/infra_config#207 for the missing DNS timeout.' }

test('each clickable control has its own brightness pulse before any review starts', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  on('config.set', (_, e) => ({ value: e.value }))
  on('env.get', () => ({ value: undefined }))
  on('tool.register', () => ({ value: { tool: 'mcp__pr-review-queue__offer_choices' } }))
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('process.run', (_, e) => outputFor(e.argv, QUEUE))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await clock.settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  await ui.press({ key: 'edit' })
  await offer($, 'example/infra_config#207', [APPROVE, BLOCK])

  const tree = (await ui.drawn()) as any
  const buttons = tree.children.flatMap((row: any) => row.children.filter((node: any) => node.type === 'Button'))
  const scopes = buttons.map((button: any) => button.hover.scope)
  // Two header controls and three scopes, two eyes, two PRs, two review actions, and the empty My PRs row's eye, whose scopes stay closed.
  expect(buttons).toHaveLength(12)
  expect(new Set(scopes).size).toBe(buttons.length)
  for (const button of buttons) {
    expect(button.hover.inverse).toBe(false)
    for (const span of button.children.filter((node: any) => node.children?.join('').trim())) {
      expect(span.hover.scope).toBe(button.hover.scope)
    }
  }
  const label = async () => {
    const root = (await ui.drawn()) as any
    return root.children[0].children.find((node: any) => node.props?.key === 'toggle').children[0]
  }
  const shades: string[] = []
  for (let i = 0; i <= 8; i++) {
    const count = await label()
    expect(count.props.color).toBe('warning')
    shades.push(count.hover.color)
    if (i < 8) await clock.advance(250)
  }
  expect(new Set(shades).size).toBe(5)
  expect(shades[8]).toBe(shades[0])

  await ui.press({ key: 'visibility-example/infra_config#207' })
  const hiddenRow = ((await ui.drawn()) as any).children[1]
  expect(hiddenRow.children.filter((node: any) => node.type === 'Button')).toHaveLength(1)
  const hiddenText = hiddenRow.children.find((node: any) => node.props?.strikethrough)
  expect(hiddenText).toBeTruthy()
  expect(hiddenText.hover).toBeUndefined()
  await queueSwitch($, 'off')
  await clock.advance(750)
  await queueSwitch($, 'on')
  await clock.settle()
  await ui.press({ key: 'edit' })
  expect((await label()).hover.color).toBe(shades[8])

  // An ANSI theme pulses its own warning color between normal and dim.
  await $.config.set({ key: 'theme', previous: 'dark', value: 'dark-ansi', provider: { plugin: 'engine', tier: 'core' }, origin: { kind: 'composer' } })
  await clock.advance(250)
  const native = (await label()).hover
  await clock.advance(1000)
  expect(native.color).toBe('warning')
  expect((await label()).hover).toMatchObject({ color: 'warning', dimColor: !native.dimColor })
  await ui.unmount()
})

test('offered choices show as bracketed buttons after the pull request, and a press sends its action', async ($, on) => {
  const submitted: { text: string; asUser?: boolean }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ text: e.text, asUser: (e.origin as { asUser?: boolean } | undefined)?.asUser })
    return { text: e.text }
  })
  const { ui } = await reviewSession($, on)

  // The buttons keep the agent's order, and the title takes whatever room is left.
  const answer = await offer($, 'example/infra_config#207', [NITS, APPROVE, BLOCK])
  expect(JSON.stringify(answer)).toContain('shows ✓🗩 ✓ ⊘ on example/infra_config#207')
  await settle()
  expect((await linesOf(ui))[1]).toBe('○ example/infra_config#207 [✓🗩 ] [✓] [⊘] Add a D…')

  // The brackets are light blue, the check green, and the request-changes sign red.
  const button = (await ui.find({ type: 'Button', key: 'choice-⊘-example/infra_config#207' })) as any
  expect(button.children.map((t: any) => t.props?.color)).toEqual(['#87cefa', 'error', '#87cefa'])

  await ui.press({ key: 'choice-✓🗩-example/infra_config#207' })
  await settle()
  expect(submitted).toEqual([{ text: `✓🗩 ${NITS.action}`, asUser: true }])
  // The press takes the buttons away and gives the title its room back.
  expect((await linesOf(ui))[1]).toMatch(/^○ example\/infra_config#207 Add a DNS check/)
  await ui.unmount()
})

test('posting a review takes its choice buttons away', async ($, on) => {
  const { ui } = await reviewSession($, on)
  await offer($, 'example/infra_config#207', [APPROVE, { glyph: '🗩', action: 'Comment on example/infra_config#207.' }])
  await settle()
  expect((await linesOf(ui))[1]).toBe('○ example/infra_config#207 [✓] [🗩 ] Add a DNS ch…')
  await $.tool.call({ tool: 'Bash', command: 'gh pr review 207 --repo example/infra_config --approve' })
  await settle()
  expect((await linesOf(ui))[1]).toMatch(/^✓ example\/infra_config#207 Add a DNS check/)
  await ui.unmount()
})

test('an offer with a glyph outside the palette is refused, and one for a pull request not listed says so', async ($, on) => {
  const { ui } = await reviewSession($, on)
  // A variation selector after a palette glyph is accepted; a glyph outside the palette, or three glyphs, is not.
  expect(JSON.stringify(await offer($, 'example/infra_config#207', [{ glyph: '✓\uFE0F', action: 'Approve.' }]))).not.toContain('deny')
  expect(JSON.stringify(await offer($, 'example/infra_config#207', [{ glyph: '👍', action: 'Approve.' }]))).toContain('deny')
  expect(JSON.stringify(await offer($, 'example/infra_config#207', [{ glyph: '✓🗩🗈', action: 'All.' }]))).toContain('deny')
  expect(JSON.stringify(await offer($, 'example/other#1', [APPROVE]))).toContain('is not showing example/other#1')
  await ui.unmount()
})

test("a complete check forgets only hidden pull requests its own query hid", async ($, on) => {
  // Another session's query lists other pull requests, so its absence here proves nothing.
  const store = new Map<string, unknown>([['hiddenRefs', [{ ref: 'acme/elsewhere#4', query: 'another-query' }, 'acme/gone#9']]])
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  sharedCache(on, new Map(), { now: 1_000_000 }, true, {}, store)
  on('process.run', (_, e) => outputFor(e.argv, QUEUE))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  expect(store.get('hiddenRefs')).toEqual([{ ref: 'acme/elsewhere#4', query: 'another-query' }])
})

test('the list stays drawn after every listed pull request was posted', async ($, on) => {
  const { ui } = await reviewSession($, on)
  await $.tool.call({ tool: 'Bash', command: 'gh pr review 207 --repo example/infra_config --approve' })
  await $.tool.call({ tool: 'Bash', command: 'gh pr review 31 --repo example/storefront-api --comment -b ok' })
  await settle()
  const lines = await linesOf(ui)
  expect(lines[0]).toContain('Reviews waiting: 0')
  expect(lines.slice(1, -1).map(line => line.slice(0, 2))).toEqual(['✓ ', '✓ '])
  expect(lines.at(-1)).toBe(' My PRs: 0')
  await ui.unmount()
})

test('a hidden row beyond the nine-row limit keeps its place while its eye is toggled', async ($, on) => {
  const items = Array.from({ length: 10 }, (_, i) => ({ repo: 'acme/app', number: i + 1, title: `Change ${i + 1}`, kind: 'new' }))
  const many = JSON.stringify({ summary: { total: 10, new: 10, re_review: 0 }, sources: { search: { status: 'ok' } }, complete: true, items })
  const store = new Map<string, unknown>([['hiddenRefs', ['acme/app#10']]])
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  sharedCache(on, new Map(), { now: 1_000_000 }, true, {}, store)
  on('process.run', (_, e) => outputFor(e.argv, many))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  await ui.press({ key: 'edit' })
  expect((await linesOf(ui))[9]).toStartWith(' ○ acme/app#10 ')
  expect(JSON.stringify(await offer($, 'acme/app#10', [APPROVE]))).toContain('is not showing acme/app#10')
  expect(JSON.stringify(await offer($, 'acme/app#9', [APPROVE]))).toContain('is not showing acme/app#9')
  await ui.press({ key: 'visibility-acme/app#10' })
  expect((await linesOf(ui))[9]).toStartWith(' ○ acme/app#10 ')
  expect(JSON.stringify(await offer($, 'acme/app#10', [APPROVE]))).toContain('shows ✓ on acme/app#10')
  await ui.press({ key: 'edit' })
  expect((await linesOf(ui))[9]).toStartWith('○ acme/app#9 ')
  expect(store.get('hiddenRefs')).toEqual([])
  await ui.unmount()
})

test('offering buttons opens a collapsed list, and a pull request the list does not draw gets the words-only answer', async ($, on) => {
  const items = Array.from({ length: 11 }, (_, i) => ({ repo: 'acme/app', number: i + 1, title: `Change ${i + 1}`, kind: 'new' }))
  const many = JSON.stringify({ summary: { total: 11, new: 11, re_review: 0 }, sources: { search: { status: 'ok' } }, complete: true, items })
  const store = new Map<string, unknown>([['hiddenRefs', ['acme/app#1']]])
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  sharedCache(on, new Map(), { now: 1_000_000 }, true, {}, store)
  on('process.run', (_, e) => outputFor(e.argv, many))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  const approve = (ref: string) => [{ glyph: '✓', action: `Approve ${ref}.` }]

  // acme/app#1 is hidden, and acme/app#11 is the tenth waiting row, past the nine the list draws.
  expect(JSON.stringify(await offer($, 'acme/app#1', approve('acme/app#1')))).toContain('is not showing acme/app#1')
  expect(JSON.stringify(await offer($, 'acme/app#11', approve('acme/app#11')))).toContain('is not showing acme/app#11')
  // The list stays collapsed: no row is drawn.
  expect(await ui.find({ type: 'Button', key: 'pr-acme/app#2' })).toBeFalsy()

  // A drawn row's buttons open the collapsed list.
  expect(JSON.stringify(await offer($, 'acme/app#2', approve('acme/app#2')))).toContain('shows ✓ on acme/app#2')
  await settle()
  expect((await linesOf(ui))[1]).toMatch(/^○ acme\/app#2 \[✓\]/)
  await ui.unmount()
})

/** A session whose queue fetches are counted, with a clock the test moves. */
async function refreshSession($: Parameters<Body>[0], on: On) {
  const ran: string[][] = []
  const clock = { now: 1_000_000 }
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  sharedCache(on, new Map(), clock)
  on('process.run', (_, e) => (recordAid(ran, e.argv), outputFor(e.argv, QUEUE)))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const answer = (await queueSwitch($, 'on')) as { text: string }
  await settle()
  /** Moves the clock, then turns the queue off and on, which checks the shared result at once. */
  const after = async (ms: number) => {
    clock.now += ms
    await queueSwitch($, 'off')
    await queueSwitch($, 'on')
    await settle()
    return ran.length
  }
  return { answer: answer.text, fetches: () => ran.length, after }
}

test('the queue fetches a new result every 2 minutes by default', async ($, on) => {
  const { answer, fetches, after } = await refreshSession($, on)
  expect(answer).toBe('The PR review queue is on. It checks your review queue every 2 minutes.')
  expect(fetches()).toBe(1)
  expect(await after(90_000)).toBe(1)
  expect(await after(60_000)).toBe(2)
})

test('the refreshMinutes option sets how often the queue fetches', { options: { refreshMinutes: 10 } }, async ($, on) => {
  const { answer, fetches, after } = await refreshSession($, on)
  expect(answer).toBe('The PR review queue is on. It checks your review queue every 10 minutes.')
  expect(fetches()).toBe(1)
  expect(await after(6 * 60_000)).toBe(1)
  expect(await after(5 * 60_000)).toBe(2)
})

/** One of my pull requests as the My PRs search returns it; a test overrides the fields it is about. */
function minePr(number: number, extra: Record<string, unknown> = {}) {
  return {
    number,
    title: `Mine ${number}`,
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    repository: { nameWithOwner: 'acme/app' },
    author: { login: 'me' },
    commits: { nodes: [{ commit: { committedDate: '2026-12-01T00:00:00Z', statusCheckRollup: { state: 'SUCCESS' } } }] },
    reviews: { nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
    ...extra,
  }
}

const AFTER_HEAD = '2026-12-02T00:00:00Z'
const BEFORE_HEAD = '2026-11-30T00:00:00Z'

/**
 * A session with the queue on, an empty review queue scoped to acme, and my
 * pull requests from `prs`. Review texts come from `bodies` by id, and the
 * model reads any text containing "fix" as a finding.
 */
async function mineSession(
  $: Parameters<Body>[0],
  on: On,
  prs: unknown[],
  bodies: Record<string, string> = {},
  {
    onAsk,
    failAddress,
    files = new Map<string, string>(),
    clock = { now: 1_000_000 },
  }: { onAsk?: () => void; failAddress?: boolean; files?: Map<string, string>; clock?: { now: number } } = {},
) {
  const store = new Map<string, unknown>()
  const ghCalls: string[][] = []
  const asked: string[] = []
  const started: string[] = []
  const queue = JSON.stringify({ scope: { owners: ['acme'] }, summary: { total: 0 }, sources: { search: { status: 'ok' } }, complete: true, items: [] })
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  sharedCache(on, files, clock, true, {}, store)
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'gh') return outputFor(e.argv, queue)
    ghCalls.push([...e.argv])
    if (e.argv.some(arg => arg.startsWith('query=query($ids'))) {
      const ids = e.argv.filter(arg => arg.startsWith('ids[]=')).map(arg => arg.slice('ids[]='.length))
      return outputFor(e.argv, '', JSON.stringify({ data: { nodes: ids.map(id => ({ id, body: bodies[id] ?? '' })) } }))
    }
    return outputFor(e.argv, '', JSON.stringify({ data: { search: { issueCount: prs.length, nodes: prs } } }))
  })
  on('model.complete', (_, e) => {
    onAsk?.()
    asked.push(e.prompt)
    return { value: { isAnswered: true, text: JSON.stringify({ hasFindings: /fix/i.test(e.prompt.split('<review>')[1] ?? '') }), usage: { input_tokens: 1, output_tokens: 1 }, model: 'haiku' } as never }
  })
  on('command.run', { command: 'pr-review-queue:address' }, (_, e) => {
    started.push(e.args)
    if (failAddress) throw new Error('no session')
    return { text: '' }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  /** Moves the clock past the refresh interval and checks again. */
  const refetch = async () => {
    clock.now += 3 * 60_000
    await queueSwitch($, 'off')
    await queueSwitch($, 'on')
    await settle()
  }
  return { ui, store, files, clock, ghCalls, asked, started, refetch }
}

test('My PRs searches my open pull requests that are not drafts, in the owners the review queue reports', async ($, on) => {
  const { ui, ghCalls } = await mineSession($, on, [minePr(1)])
  expect(ghCalls[0]).toContain('q=is:pr is:open draft:false archived:false author:@me user:acme sort:updated-desc')
  const lines = await linesOf(ui)
  expect(lines[0]).toBe(' Reviews waiting: 0')
  expect(lines[1]).toEndWith('My PRs: 1 ▶')
  await ui.unmount()
})

test('each of my pull requests shows whether it can merge', async ($, on) => {
  const prs = [
    minePr(1),
    minePr(2, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
    minePr(3, { mergeStateStatus: 'BLOCKED', commits: { nodes: [{ commit: { committedDate: '2026-12-01T00:00:00Z', statusCheckRollup: { state: 'FAILURE' } } }] } }),
    minePr(4, { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }),
    minePr(5, { isDraft: true, mergeStateStatus: 'DRAFT' }),
  ]
  const { ui } = await mineSession($, on, prs)
  await ui.press({ key: 'mine-toggle' })
  const lines = await linesOf(ui)
  expect(lines.slice(2)).toEqual([
    '● acme/app#1 ready Mine 1',
    '● acme/app#2 conflicts Mine 2',
    '● acme/app#3 CI failing Mine 3',
    '● acme/app#4 needs approval Mine 4',
    '● acme/app#5 draft Mine 5',
  ])
  const tones = (await ui.findAll({ type: 'Text', text: '●' })).map(node => node.props?.color)
  expect(tones).toEqual(['success', 'error', 'error', 'warning', 'inactive'])
  await ui.unmount()
})

test('open review threads from others count as findings, and the button runs the address command', async ($, on) => {
  const thread = (id: string, login: string, extra: Record<string, unknown> = {}) =>
    ({ id, isResolved: false, isOutdated: false, comments: { nodes: [{ author: { login } }] }, ...extra })
  const prs = [
    minePr(1, {
      reviewThreads: {
        totalCount: 4,
        nodes: [thread('t1', 'alice'), thread('t2', 'alice', { isResolved: true }), thread('t3', 'alice', { isOutdated: true }), thread('t4', 'me')],
      },
    }),
    minePr(2),
  ]
  const { ui, started } = await mineSession($, on, prs)
  await ui.press({ key: 'mine-toggle' })
  const lines = await linesOf(ui)
  expect(lines[2]).toBe('● acme/app#1 ready [1 finding] Mine 1')
  expect(lines[3]).toBe('● acme/app#2 ready Mine 2')
  await ui.press({ key: 'findings-acme/app#1' })
  await settle()
  expect(started).toEqual(['acme/app#1'])
  expect(await ui.find({ type: 'Button', key: 'findings-acme/app#1' })).toBeFalsy()
  expect((await ui.find({ type: 'Text', text: '[1 finding]' }))?.props?.color).toBe('warning')
  await ui.unmount()
})

test("a person's review after the head commit counts when the model reads it as asking for something", async ($, on) => {
  const review = (id: string, state: string, submittedAt: string, typename = 'User', login = 'alice') =>
    ({ id, state, submittedAt, author: { __typename: typename, login } })
  const prs = [
    minePr(1, { reviews: { nodes: [review('r1', 'APPROVED', AFTER_HEAD)] } }),
    minePr(2, { reviews: { nodes: [review('r2', 'APPROVED', AFTER_HEAD)] } }),
    minePr(3, { reviews: { nodes: [review('r3', 'COMMENTED', AFTER_HEAD, 'Bot', 'copilot-pull-request-reviewer')] } }),
    minePr(4, { reviews: { nodes: [review('r4', 'APPROVED', BEFORE_HEAD)] } }),
    minePr(5, { reviewDecision: 'CHANGES_REQUESTED', reviews: { nodes: [review('r5', 'CHANGES_REQUESTED', AFTER_HEAD)] } }),
    minePr(6, { reviewDecision: 'CHANGES_REQUESTED', reviews: { nodes: [review('r6', 'CHANGES_REQUESTED', BEFORE_HEAD)] } }),
  ]
  const bodies = { r1: 'LGTM, but fix the typo in the README.', r2: 'LGTM', r3: 'Please fix everything.', r4: 'Please fix this.' }
  const { ui, store, asked } = await mineSession($, on, prs, bodies)
  await ui.press({ key: 'mine-toggle' })
  const lines = await linesOf(ui)
  expect(lines.slice(2)).toEqual([
    '● acme/app#1 ready [1 finding] Mine 1',
    '● acme/app#2 ready Mine 2',
    '● acme/app#3 ready Mine 3',
    '● acme/app#4 ready Mine 4',
    // The band is 50 columns wide, so this row has no room left for its title.
    '● acme/app#5 changes requested [1 finding]',
    '● acme/app#6 changes requested Mine 6',
  ])
  // Only the two people's reviews after the head commit reach the model, and their verdicts are kept.
  expect(asked).toHaveLength(2)
  expect(store.get('reviewVerdicts')).toEqual({ [`r1@${AFTER_HEAD}`]: true, [`r2@${AFTER_HEAD}`]: false })
  await ui.unmount()
})

test('a kept verdict is not asked again on the next check', async ($, on) => {
  const prs = [minePr(1, { reviews: { nodes: [{ id: 'r1', state: 'APPROVED', submittedAt: AFTER_HEAD, author: { __typename: 'User', login: 'alice' } }] } })]
  const { ui, asked, ghCalls, refetch } = await mineSession($, on, prs, { r1: 'Please fix the name.' })
  expect(asked).toHaveLength(1)
  await refetch()
  // The second check searched again and found the verdict kept.
  expect(ghCalls.filter(argv => argv.some(arg => arg.startsWith('q=')))).toHaveLength(2)
  expect(asked).toHaveLength(1)
  await ui.unmount()
})

test('a failed My PRs search shows its reason under the review count', async ($, on) => {
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  sharedCache(on)
  on('process.run', (_, e) =>
    e.argv[0] === 'gh'
      ? { value: { exitCode: 1, stdout: '', stderr: 'HTTP 502: bad gateway', isStdoutTruncated: false, isStderrTruncated: false } }
      : outputFor(e.argv, EMPTY),
  )
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  const lines = await linesOf(ui)
  expect(lines[1]).toBe(' The My PRs check failed: gh did not answer (HTTP 502: bad gateway)')
  await ui.unmount()
})

test('an edited review is read again', async ($, on) => {
  const review = { id: 'r1', state: 'APPROVED', submittedAt: AFTER_HEAD, updatedAt: AFTER_HEAD, author: { __typename: 'User', login: 'alice' } }
  const bodies: Record<string, string> = { r1: 'LGTM' }
  const { ui, asked, refetch } = await mineSession($, on, [minePr(1, { reviews: { totalCount: 1, nodes: [review] } })], bodies)
  await ui.press({ key: 'mine-toggle' })
  expect((await linesOf(ui))[2]).toBe('● acme/app#1 ready Mine 1')
  review.updatedAt = '2026-12-03T00:00:00Z'
  bodies.r1 = 'LGTM, but please fix the name.'
  await refetch()
  await ui.press({ key: 'mine-toggle' })
  expect(asked).toHaveLength(2)
  expect((await linesOf(ui))[2]).toBe('● acme/app#1 ready [1 finding] Mine 1')
  await ui.unmount()
})

test('a findings command that cannot start leaves the button to press again', async ($, on) => {
  const thread = { id: 't1', isResolved: false, isOutdated: false, comments: { nodes: [{ author: { login: 'alice' } }] } }
  const prs = [minePr(1, { reviewThreads: { totalCount: 1, nodes: [thread] } })]
  const { ui, started } = await mineSession($, on, prs, {}, { failAddress: true })
  await ui.press({ key: 'mine-toggle' })
  await ui.press({ key: 'findings-acme/app#1' })
  await settle()
  expect(started).toEqual(['acme/app#1'])
  expect(await ui.find({ type: 'Button', key: 'findings-acme/app#1' })).toBeTruthy()
  expect((await ui.find({ type: 'Text', text: '1 finding' }))?.props?.color).toBe('error')
  await ui.unmount()
})

test('a pull request with more reviews than one check reads makes the list partial', async ($, on) => {
  const { ui } = await mineSession($, on, [minePr(1, { reviews: { totalCount: 31, nodes: [] } })])
  expect((await linesOf(ui))[1]).toEndWith('My PRs: 1 (partial) ▶')
  await ui.unmount()
})

test('a long check renews its claim, and leaves the shared file to a session that took it over', async ($, on) => {
  const review = (id: string) => ({ id, state: 'APPROVED', submittedAt: AFTER_HEAD, author: { __typename: 'User', login: 'alice' } })
  const prs = [minePr(1, { reviews: { totalCount: 2, nodes: [review('r1'), review('r2')] } })]
  const claims: { claimedAt: number; now: number }[] = []
  const files = new Map<string, string>()
  const clock = { now: 1_000_000 }
  const onAsk = () => {
    const shared = onlyFile(files, 'mine')
    claims.push({ claimedAt: shared.claimedAt, now: clock.now })
    clock.now += 100_000
    // Another session takes the claim over while the second review is read.
    if (claims.length === 2) files.set([...files.keys()].find(path => path.includes('/mine-'))!, JSON.stringify({ claimedBy: 'other-session', claimedAt: clock.now }))
  }
  const session = await mineSession($, on, prs, { r1: 'Please fix A.', r2: 'Please fix B.' }, { onAsk, files, clock })
  expect(claims).toHaveLength(2)
  // Each model call starts with the claim renewed to that moment.
  for (const claim of claims) expect(claim.claimedAt).toBe(claim.now)
  expect(onlyFile(files, 'mine').claimedBy).toBe('other-session')
  expect(onlyFile(files, 'mine').result).toBeUndefined()
  await session.ui.unmount()
})

test('My PRs draws every row, so the band scrolls instead of cutting the list', async ($, on) => {
  const prs = Array.from({ length: 12 }, (_, i) => minePr(i + 1))
  const { ui } = await mineSession($, on, prs)
  await ui.press({ key: 'mine-toggle' })
  await ui.press({ key: 'mine-edit' })
  await ui.press({ key: 'visibility-acme/app#11' })
  let lines = await linesOf(ui)
  expect(lines).toHaveLength(14)
  expect(lines[12]).toContain('● acme/app#11 ')
  await ui.press({ key: 'mine-edit' })
  lines = await linesOf(ui)
  expect(lines[1]).toEndWith('My PRs: 11 ▼')
  expect(lines.slice(2).map(line => line.split(' ')[1])).toEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12].map(n => `acme/app#${n}`),
  )
  expect(lines.some(line => line.includes('more are not shown'))).toBe(false)
  await ui.unmount()
})

/** A session with two pull requests waiting on my review and one of my own. */
async function bothSession($: Parameters<Body>[0], on: On) {
  const mineOut = JSON.stringify({ data: { search: { issueCount: 1, nodes: [minePr(1)] } } })
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  sharedCache(on)
  on('process.run', (_, e) => outputFor(e.argv, QUEUE, mineOut))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await queueSwitch($, 'on')
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  return { ui }
}

const SCOPES_FILE = '/home/me/.config/pr-review-queue/config.json'

/** A session whose workspace is example/infra_config, recording each AID run and My PRs search. */
async function scopeSession(
  $: Parameters<Body>[0],
  on: On,
  store = new Map<string, unknown>(),
  { hasOrigin = true, args = 'on', scopes }: { hasOrigin?: boolean; args?: string; scopes?: string | object } = {},
) {
  const files = new Map<string, string>()
  if (scopes !== undefined) files.set(SCOPES_FILE, typeof scopes === 'string' ? scopes : JSON.stringify(scopes))
  const toasts: string[] = []
  const aid: string[][] = []
  const searches: string[] = []
  const workspace = { owner: 'example' }
  // AID names the owner it was given, none for a workspace with no remote, or the workspace's own.
  const queueFor = (argv: readonly string[]) => {
    const owner = argv.includes('--owner') ? argv[argv.indexOf('--owner') + 1]! : argv.includes('/') ? undefined : workspace.owner
    const query = `is:pr is:open review-requested:@me${owner ? ` user:${owner}` : ''} sort:updated-desc`
    return JSON.stringify({ ...JSON.parse(QUEUE), scope: { owners: owner ? [owner] : [], query } })
  }
  on('command.register', () => ({ value: { command: 'pr-queue' } }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', (_, e) => (toasts.push(String(e.text)), { value: undefined }))
  sharedCache(on, files, { now: 1_000_000 }, true, {}, store)
  on('process.run', (_, e) => {
    if (e.argv[0] === 'git') {
      if (!hasOrigin) return { value: { exitCode: 2, stdout: '', stderr: 'no such remote', isStdoutTruncated: false, isStderrTruncated: false } }
      return outputFor(e.argv, 'git@github.com:example/infra_config.git\n')
    }
    if (e.argv[0] === 'gh') searches.push(e.argv.find(arg => arg.startsWith('q='))!)
    else recordAid(aid, e.argv)
    return outputFor(e.argv, queueFor(e.argv))
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/home/me/src/infra_config', surface: 'terminal', isInteractive: true })
  const answer = (await queueSwitch($, args)) as { text: string }
  await settle()
  const ui = await $.ui.mount({ ...QUEUE_VIEW, surface: 'terminal' })
  /** Starts the mod again as a session in another directory whose repository has this owner. */
  const openIn = async (cwd: string, owner: string, args: string) => {
    workspace.owner = owner
    await queueSwitch($, 'off')
    await $.session.start({ cwd, surface: 'terminal', isInteractive: true })
    await queueSwitch($, args)
    await settle()
  }
  const scopesFile = () => JSON.parse(files.get(SCOPES_FILE)!)
  return { ui, store, aid, searches, files, answer, openIn, toasts, scopesFile }
}

test('the scope buttons show beside a list while its eyes do, and a picked scope is kept and used', async ($, on) => {
  const { ui, aid, searches, scopesFile } = await scopeSession($, on)
  expect(searches.at(-1)).toBe('q=is:pr is:open draft:false archived:false author:@me user:example sort:updated-desc')
  expect(await ui.find({ type: 'Button', key: 'scope-repo' })).toBeFalsy()

  await ui.press({ key: 'edit' })
  let lines = await linesOf(ui)
  expect(lines[0]).toStartWith(' [Repo] [Org] [All] Reviews waiting: 2')
  // The other list's controls stay closed until its own button opens them.
  expect(lines.at(-1)).not.toContain('[Org]')
  await ui.press({ key: 'mine-edit' })
  lines = await linesOf(ui)
  expect(lines[0]).toContain('[Repo] [Org] [All] Reviews waiting: 2')
  expect(lines.at(-1)).toBe(' [Repo] [Org] [All] My PRs: 0')
  expect((await ui.find({ type: 'Text', text: '[Org]' }))?.props).toMatchObject({ color: 'suggestion', bold: true })
  expect((await ui.find({ type: 'Text', text: '[Repo]' }))?.props?.color).toBe('inactive')

  // The repo scope runs the search its owner's org scope already ran, so it shows that result's part of this repository.
  await ui.press({ key: 'scope-repo' })
  await settle()
  expect(aid).toEqual([['AID.review-queue', '--json']])
  expect(searches.at(-1)).toBe('q=is:pr is:open draft:false archived:false author:@me user:example sort:updated-desc')
  // Only the scope that was picked is written, under the session's directory.
  expect(scopesFile()).toEqual({ directories: { '~/src/infra_config': { reviews: 'repo' } } })
  lines = await linesOf(ui)
  expect(lines[0]).toContain('Reviews waiting: 1')
  expect(await ui.find({ type: 'Button', key: A })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: B })).toBeFalsy()

  await ui.press({ key: 'mine-scope-repo' })
  await settle()
  expect(searches.at(-1)).toBe('q=is:pr is:open draft:false archived:false author:@me repo:example/infra_config sort:updated-desc')

  // The all scope names no owner, so AID and the My PRs search cover every repository.
  await ui.press({ key: 'scope-all' })
  await ui.press({ key: 'mine-scope-all' })
  await settle()
  expect(aid.at(-1)).toEqual(['AID.review-queue', '--json', '--workspace', '/'])
  expect(searches.at(-1)).toBe('q=is:pr is:open draft:false archived:false author:@me sort:updated-desc')
  expect(scopesFile()).toEqual({ directories: { '~/src/infra_config': { reviews: 'all', mine: 'all' } } })
  await ui.unmount()
})

test('a new session uses the scopes the file gives its directory', async ($, on) => {
  const { ui, aid, searches } = await scopeSession($, on, undefined, { scopes: { directories: { '/home/me/src/infra_config/': { reviews: 'all', mine: 'repo' } } } })
  expect(aid[0]).toEqual(['AID.review-queue', '--json', '--workspace', '/'])
  expect(searches[0]).toBe('q=is:pr is:open draft:false archived:false author:@me repo:example/infra_config sort:updated-desc')
  await ui.unmount()
})

test('a Repo review scope with no GitHub remote leaves the Org My PRs search working', async ($, on) => {
  const { ui, searches } = await scopeSession($, on, undefined, { hasOrigin: false, scopes: { default: { reviews: 'repo' } } })
  const lines = await linesOf(ui)
  expect(lines[0]).toEndWith('The PR review check failed: the workspace has no GitHub repository')
  expect(searches[0]).toBe('q=is:pr is:open draft:false archived:false author:@me user:example sort:updated-desc')
  await ui.unmount()
})

test('the reviews list turns on alone, and My PRs is neither searched nor drawn', async ($, on) => {
  const { ui, aid, searches, answer } = await scopeSession($, on, undefined, { args: 'reviews on' })
  expect(answer.text).toBe('Reviews waiting is on and My PRs is off. The queue checks every 2 minutes.')
  expect(aid).toEqual([['AID.review-queue', '--json']])
  expect(searches).toEqual([])
  const lines = await linesOf(ui)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('Reviews waiting: 2')
  await ui.unmount()
})

test('My PRs turns on alone, and the review queue is neither fetched nor drawn', async ($, on) => {
  const { ui, aid, searches, answer } = await scopeSession($, on, undefined, { args: 'mine on' })
  expect(answer.text).toBe('My PRs is on and Reviews waiting is off. The queue checks every 2 minutes.')
  expect(aid).toEqual([])
  expect(searches).toEqual(['q=is:pr is:open draft:false archived:false author:@me user:example sort:updated-desc'])
  const lines = await linesOf(ui)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('My PRs: 0')
  await ui.unmount()
})

test('each list switches without the other, and on and off switch both', async ($, on) => {
  const { ui } = await scopeSession($, on, undefined, { args: 'mine' })
  const shows = async (args: string) => {
    const { text } = (await queueSwitch($, args)) as { text: string }
    await settle()
    const has = async (label: RegExp) => Boolean(await ui.find({ type: 'Text', text: label }))
    return { text, reviews: await has(/Reviews waiting: 2/), mine: await has(/My PRs: 0/) }
  }
  expect(await shows('reviews')).toMatchObject({ reviews: true, mine: true })
  expect(await shows('mine off')).toMatchObject({ reviews: true, mine: false })
  expect(await shows('reviews off')).toEqual({ text: 'The PR review queue is off.', reviews: false, mine: false })
  expect(await shows('on')).toMatchObject({ reviews: true, mine: true })
  expect(await shows('reviews')).toMatchObject({ reviews: false, mine: true })
  // With no list named, a queue with either list on goes off.
  expect(await shows('')).toEqual({ text: 'The PR review queue is off.', reviews: false, mine: false })
  await ui.unmount()
})

test('an argument the command does not know changes nothing', async ($, on) => {
  const { ui } = await scopeSession($, on, undefined, { args: 'reviews on' })
  for (const args of ['review off', 'mine maybe', 'off now']) {
    expect(((await queueSwitch($, args)) as { text: string }).text).toStartWith('Usage: /pr-queue')
  }
  await settle()
  expect(await linesOf(ui)).toHaveLength(1)
  await ui.unmount()
})

test('sessions running the same query share one updater, whatever their directory or other list', async ($, on) => {
  const { ui, aid, searches, files, openIn } = await scopeSession($, on, undefined, { args: 'reviews on' })
  expect(aid).toHaveLength(1)
  // Another repository of the same owner, with both lists on, fetches only the list no session fetched yet.
  await openIn('/home/me/src/storefront-api', 'example', 'on')
  expect(aid).toHaveLength(1)
  expect(searches).toHaveLength(1)
  expect((await linesOf(ui))[0]).toContain('Reviews waiting: 2')
  // A third attaches to both.
  await openIn('/home/me/src/third', 'example', 'on')
  expect(aid).toHaveLength(1)
  expect(searches).toHaveLength(1)
  expect(files.size).toBe(2)
  // Another owner is another query.
  await openIn('/home/me/src/other', 'acme', 'on')
  expect(aid).toHaveLength(2)
  expect(searches).toHaveLength(2)
  expect(files.size).toBe(4)
  await ui.unmount()
})

test('a session attaches to the same query while another session is still running it', async ($, on) => {
  const { ui, aid, files, openIn } = await scopeSession($, on, undefined, { args: 'reviews on' })
  const path = [...files.keys()][0]!
  const done = files.get(path)!
  files.set(path, JSON.stringify({ claimedBy: 'other-session', claimedAt: 1_000_000 }))
  await openIn('/home/me/src/storefront-api', 'example', 'reviews on')
  expect(aid).toHaveLength(1)
  expect((await linesOf(ui)).join('')).not.toContain('Reviews waiting: 2')
  // Its result arrives, and the waiting session shows it without a run of its own.
  files.set(path, done)
  await openIn('/home/me/src/storefront-api', 'example', 'reviews on')
  expect(aid).toHaveLength(1)
  expect((await linesOf(ui))[0]).toContain('Reviews waiting: 2')
  await ui.unmount()
})

test('findings that changed while My PRs was off show a fresh button when it comes back', async ($, on) => {
  const thread = { id: 't1', isResolved: false, isOutdated: false, comments: { nodes: [{ author: { login: 'alice' } }] } }
  const prs = [minePr(1, { reviewThreads: { totalCount: 1, nodes: [thread] } })]
  const { ui, clock } = await mineSession($, on, prs, {}, { failAddress: true })
  await ui.press({ key: 'mine-toggle' })
  await ui.press({ key: 'findings-acme/app#1' })
  await settle()
  const findingsColor = async () => (await ui.find({ type: 'Text', text: '1 finding' }))?.props?.color
  const reopen = async () => {
    await queueSwitch($, 'mine off')
    clock.now += 3 * 60_000
    await queueSwitch($, 'mine on')
    await settle()
    await ui.press({ key: 'mine-toggle' })
  }
  expect(await findingsColor()).toBe('error')
  // The same finding keeps the marker of the attempt at it.
  await reopen()
  expect(await findingsColor()).toBe('error')
  // Another finding took its place, which nothing has been tried on.
  thread.id = 't2'
  await reopen()
  expect(await findingsColor()).toBe('warning')
  await ui.unmount()
})

test('a pull request v0.9.0 hid is forgotten once both lists of its query no longer show it', async ($, on) => {
  // 43278213 is the query v0.9.0 stored for this session's directory, options and scopes.
  const gone = { ref: 'acme/gone#9', query: '43278213' }
  const elsewhere = { ref: 'acme/elsewhere#4', query: 'another-query' }
  const store = new Map<string, unknown>([['hiddenRefs', [gone, elsewhere]]])
  const { ui } = await scopeSession($, on, store, { args: 'reviews on' })
  // That query covered both lists, so one of them alone does not prove the pull request is gone.
  expect(store.get('hiddenRefs')).toEqual([gone, elsewhere])
  await queueSwitch($, 'mine on')
  await settle()
  expect(store.get('hiddenRefs')).toEqual([elsewhere])
  await ui.unmount()
})

test("one list's controls open, hide and close without touching the other list", async ($, on) => {
  const { ui } = await bothSession($, on)
  const has = async (key: string) => Boolean(await ui.find({ type: 'Button', key }))
  const state = async () => {
    const lines = await linesOf(ui)
    return {
      reviews: { rows: lines.some(line => line.includes('example/storefront-api#31')), eyes: await has('visibility-example/storefront-api#31'), scopes: await has('scope-org') },
      mine: { rows: lines.some(line => line.includes('acme/app#1')), eyes: await has('visibility-acme/app#1'), scopes: await has('mine-scope-org') },
    }
  }
  const closed = { rows: false, eyes: false, scopes: false }
  const open = { rows: true, eyes: true, scopes: true }
  expect(await state()).toEqual({ reviews: closed, mine: closed })

  await ui.press({ key: 'mine-edit' })
  expect(await state()).toEqual({ reviews: closed, mine: open })
  await ui.press({ key: 'edit' })
  expect(await state()).toEqual({ reviews: open, mine: open })

  // Closing one list's controls keeps its rows, and leaves the other's controls open.
  await ui.press({ key: 'mine-edit' })
  expect(await state()).toEqual({ reviews: open, mine: { rows: true, eyes: false, scopes: false } })
  // Collapsing a list closes its own controls only.
  await ui.press({ key: 'mine-edit' })
  await ui.press({ key: 'toggle' })
  expect(await state()).toEqual({ reviews: closed, mine: open })
  // A list that is turned off comes back with its controls closed.
  await queueSwitch($, 'mine off')
  await queueSwitch($, 'mine on')
  await settle()
  expect(await state()).toEqual({ reviews: closed, mine: closed })
  await ui.unmount()
})

test('a Repo scope does not forget a pull request hidden in another repository of its owner', async ($, on) => {
  const { ui, store } = await scopeSession($, on)
  await ui.press({ key: 'edit' })
  await ui.press({ key: 'visibility-example/storefront-api#31' })
  await ui.press({ key: 'scope-repo' })
  await settle()
  expect((await linesOf(ui))[0]).toContain('Reviews waiting: 1')
  expect((store.get('hiddenRefs') as { ref: string }[]).map(entry => entry.ref)).toEqual(['example/storefront-api#31'])
  await ui.unmount()
})

test('a finished review keeps its marker while its list is off and the other is checked', async ($, on) => {
  const { ui } = await reviewSession($, on)
  await ui.press({ key: A })
  await spawn($)
  await turnEnd($, 'answer', { turnId: 't1', agentId: 'agent-1' })
  expect(await dotOf(ui)).toEqual({ glyph: '●', color: 'success' })
  await queueSwitch($, 'mine on')
  await queueSwitch($, 'reviews off')
  await settle()
  expect(await ui.find({ type: 'Button', key: A })).toBeFalsy()
  await queueSwitch($, 'reviews on')
  await settle()
  await ui.press({ key: 'toggle' })
  expect(await dotOf(ui)).toEqual({ glyph: '●', color: 'success' })
  await ui.unmount()
})

test('each directory keeps its own scopes, and one with none uses the default', async ($, on) => {
  const { ui, searches, openIn, scopesFile } = await scopeSession($, on, undefined, { args: 'mine on' })
  await ui.press({ key: 'mine-edit' })
  await ui.press({ key: 'mine-scope-repo' })
  await settle()
  expect(searches.at(-1)).toContain('repo:example/infra_config')
  // The folder of repositories is not affected by the scope picked inside one of them.
  await openIn('/home/me/src', 'acme', 'mine on')
  expect(searches.at(-1)).toContain('user:acme')
  expect((await linesOf(ui)).join('')).not.toContain('failed')
  await ui.press({ key: 'mine-edit' })
  await ui.press({ key: 'mine-scope-all' })
  await settle()
  expect(scopesFile()).toEqual({ directories: { '~/src/infra_config': { mine: 'repo' }, '~/src': { mine: 'all' } } })
  await ui.unmount()
})

test('a picked scope keeps the rest of the scopes file, including how it names the directory', async ($, on) => {
  const scopes = { note: 'mine', default: { reviews: 'all' }, directories: { '/work': { mine: 'all' }, '/home/me/src/infra_config': { reviews: 'org' } } }
  const { ui, scopesFile, files } = await scopeSession($, on, undefined, { scopes })
  await ui.press({ key: 'mine-edit' })
  await ui.press({ key: 'mine-scope-repo' })
  await settle()
  expect(scopesFile()).toEqual({ ...scopes, directories: { ...scopes.directories, '/home/me/src/infra_config': { reviews: 'org', mine: 'repo' } } })
  expect(files.get(SCOPES_FILE)).toContain('\n  "directories": {\n')
  await ui.unmount()
})

test('an edit to the scopes file reaches an open session on its next check', async ($, on) => {
  const { ui, searches, files } = await scopeSession($, on, undefined, { args: 'mine on' })
  expect(searches.at(-1)).toContain('user:example')
  files.set(SCOPES_FILE, JSON.stringify({ directories: { '~/src/infra_config': { mine: 'repo' } } }))
  // Turning on a list that is on already starts a check, as the timer does.
  await queueSwitch($, 'mine on')
  await settle()
  expect(searches.at(-1)).toContain('repo:example/infra_config')
  await ui.unmount()
})

test('a scopes file with a mistake is reported and never written over', async ($, on) => {
  const broken = '{ "directories": { "~/src/infra_config": { "mine": "repo" }, } }'
  const { ui, searches, files, toasts } = await scopeSession($, on, undefined, { args: 'mine on', scopes: broken })
  expect(searches.at(-1)).toContain('user:example')
  expect(toasts.filter(text => text.includes('config.json: it could not be read'))).toHaveLength(1)
  // A scope picked meanwhile works in this session and leaves the file alone.
  await ui.press({ key: 'mine-edit' })
  await ui.press({ key: 'mine-scope-all' })
  await settle()
  expect(searches.at(-1)).not.toContain('user:example')
  expect(toasts.some(text => text.startsWith('The scope applies to this session only'))).toBe(true)
  expect(files.get(SCOPES_FILE)).toBe(broken)
  await ui.unmount()
})

test('a value that is not a scope is reported and the default is used', async ($, on) => {
  const { ui, searches, toasts } = await scopeSession($, on, undefined, {
    args: 'mine on',
    scopes: { default: { mine: 'all' }, directories: { '~/src/infra_config': { mine: 'everything' } } },
  })
  expect(searches.at(-1)).toBe('q=is:pr is:open draft:false archived:false author:@me sort:updated-desc')
  expect(toasts).toEqual(['PR review queue config.json: ~/src/infra_config has mine set to "everything", which is not repo, org or all.'])
  await ui.unmount()
})

test('a scope picked while another session writes the scopes file keeps both changes', async ($, on) => {
  const { ui, scopesFile, files } = await scopeSession($, on, undefined, { scopes: { directories: { '/work': { mine: 'org' } } } })
  await ui.press({ key: 'mine-edit' })
  // The other session's write lands after this one looked at the file and before it writes.
  const get = files.get.bind(files)
  let isPending = true
  const getWhileOtherWrites = (path: string) => {
    const text = get(path)
    if (path === SCOPES_FILE && isPending) {
      isPending = false
      files.set(path, JSON.stringify({ directories: { '/work': { mine: 'all' }, '/other': { reviews: 'repo' } } }))
    }
    return text
  }
  Object.defineProperty(files, 'get', { value: getWhileOtherWrites })
  await ui.press({ key: 'mine-scope-repo' })
  await settle()
  expect(isPending).toBe(false)
  expect(scopesFile()).toEqual({ directories: { '/work': { mine: 'all' }, '/other': { reviews: 'repo' }, '~/src/infra_config': { mine: 'repo' } } })
  await ui.unmount()
})

test('picking the scope already in use saves it for the directory without another check', async ($, on) => {
  const { ui, searches, files, scopesFile } = await scopeSession($, on, undefined, { args: 'mine on' })
  await ui.press({ key: 'mine-edit' })
  await ui.press({ key: 'mine-scope-org' })
  await settle()
  expect(scopesFile()).toEqual({ directories: { '~/src/infra_config': { mine: 'org' } } })
  expect(searches).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: /Checking/ })).toBeFalsy()
  // A default changed later no longer moves this directory.
  files.set(SCOPES_FILE, JSON.stringify({ ...scopesFile(), default: { mine: 'all' } }))
  await queueSwitch($, 'mine on')
  await settle()
  expect(searches).toHaveLength(1)
  await ui.unmount()
})

test('each list and unhide have a command of their own that answers without a turn', async ($, on) => {
  const { ui } = await scopeSession($, on, undefined, { args: 'off' })
  // No hook stands in for the engine's own run, so a command passed on to it would fail here.
  const run = async (name: string, args = '') => {
    const { text } = await $.command.run({ command: `pr-review-queue:${name}`, args } as Parameters<typeof $.command.run>[0])
    await settle()
    return text
  }
  expect(await run('mine')).toStartWith('My PRs is on and Reviews waiting is off.')
  expect(await run('reviews', 'on')).toStartWith('The PR review queue is on.')
  expect(await run('mine', ' OFF ')).toStartWith('Reviews waiting is on and My PRs is off.')
  expect(await run('reviews')).toBe('The PR review queue is off.')
  // An argument meant for /pr-queue is not read as a second list.
  expect(await run('reviews', 'mine')).toBe('Usage: /pr-review-queue:reviews [on|off]. Nothing changed.')
  expect(await run('mine', 'unhide')).toBe('Usage: /pr-review-queue:mine [on|off]. Nothing changed.')

  expect(await run('unhide')).toBe('No hidden pull request matched.')
  // A mistyped name must not count as none, which would show every hidden pull request again.
  expect(await run('unhide', 'example/infra_config#')).toBe('Usage: /pr-review-queue:unhide [owner/repo#N]. Nothing changed.')
  expect(((await queueSwitch($, 'unhide example/infra_config#')) as { text: string }).text).toStartWith('Usage: /pr-queue')
  await ui.unmount()
})
