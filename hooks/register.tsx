import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Activity, Choice, HiddenEntry, Lists, Mine, MineItem, Queue, QueueItem, ReviewStatus, Scope, Scopes } from '../types'

/** How often a new result is fetched when the refreshMinutes option is unset, and its bounds. */
const DEFAULT_REFRESH_MINUTES = 2
const MIN_REFRESH_MINUTES = 1
const MAX_REFRESH_MINUTES = 60
/** How often a session looks at the shared file for a newer result. */
const TICK_MS = 30 * 1000
/** How long a claim to fetch holds, longer than the 120 s AID.review-queue timeout. */
const CLAIM_MS = 150 * 1000
/** How long a claimer waits before reading its claim back, so a racing claim lands first. */
const CLAIM_SETTLE_MS = 1000
/** How long a shared file may fail to parse before a session writes over it. */
const UNREADABLE_MS = 2 * TICK_MS
/** How long to wait before reading a scopes file that did not parse once more. */
const REREAD_MS = 250
/** How many times a scope is saved again when another session changed the scopes file first. */
const MAX_SAVES = 5
const MAX_ROWS = 9
const COMMAND = 'pr-queue'
/** The commands in commands/ that a hook answers, so that running one starts no turn. */
const LIST_COMMANDS = { reviews: 'pr-review-queue:reviews', mine: 'pr-review-queue:mine' } as const
const UNHIDE_COMMAND = 'pr-review-queue:unhide'

const NO_LISTS: Lists = { reviews: false, mine: false }
const listsAtom = atom({ plugin: 'pr-review-queue', key: 'lists' } as const, NO_LISTS, { shape: 'lists-1' })
/** Each list's pull requests in its last good result, kept while the list is off so their markers are too. */
const seenAtom = atom({ plugin: 'pr-review-queue', key: 'seen' } as const, { reviews: [], mine: [] }, { shape: 'seen-1' })
/** Each of my pull requests' findingsKey in the last good My PRs result, kept while the list is off or changing scope. */
const findingKeysAtom = atom({ plugin: 'pr-review-queue', key: 'findingKeys' } as const, {}, { shape: 'finding-keys-1' })
const isExpanded = atom({ plugin: 'pr-review-queue', key: 'isExpanded' } as const, false)
// Change a tag when its value's fields change, so a stale stored value is dropped.
const queue = atom({ plugin: 'pr-review-queue', key: 'queue' } as const, null, { shape: 'queue-2' })
const mine = atom({ plugin: 'pr-review-queue', key: 'mine' } as const, null, { shape: 'mine-1' })
const isMineExpanded = atom({ plugin: 'pr-review-queue', key: 'isMineExpanded' } as const, false)
const DEFAULT_SCOPES: Scopes = { reviews: 'org', mine: 'org' }
const scopesAtom = atom({ plugin: 'pr-review-queue', key: 'scopes' } as const, DEFAULT_SCOPES, { shape: 'scopes-1' })
/** The scope buttons, in the order they show, with their labels. */
const SCOPE_LABELS: [Scope, string][] = [['repo', 'Repo'], ['org', 'Org'], ['all', 'All']]
const statuses = atom({ plugin: 'pr-review-queue', key: 'statuses' } as const, {}, { shape: 'statuses-2' })
const agents = atom({ plugin: 'pr-review-queue', key: 'agents' } as const, {}, { shape: 'agents-1' })
const activity = atom({ plugin: 'pr-review-queue', key: 'activity' } as const, {}, { shape: 'activity-1' })
const commandTurns = atom({ plugin: 'pr-review-queue', key: 'commandTurns' } as const, {}, { shape: 'turns-1' })
const frame = atom({ plugin: 'pr-review-queue', key: 'frame' } as const, 0)

/** Frame interval shared by hover highlights and running review markers. */
const PULSE_MS = 250
/** How many pulse frames pass between checks of the agent list. */
const RECONCILE_FRAMES = 8
/** Yellow to blue while the model reads its input or a tool runs: tokens in. */
const IN_COLORS = ['#e5c07b', '#c9bb93', '#a5b6b3', '#82b2d3', '#61afef', '#82b2d3', '#a5b6b3', '#c9bb93']
/** Yellow to red while the model writes: tokens out. */
const OUT_COLORS = ['#e5c07b', '#e4b17a', '#e3a079', '#e18e77', '#e06c75', '#e18e77', '#e3a079', '#e4b17a']
const hiddenAtom = atom({ plugin: 'pr-review-queue', key: 'hidden' } as const, [], { shape: 'hidden-2' })
const NOT_EDITING: Record<keyof Lists, string[] | null> = { reviews: null, mine: null }
/** Each list's hidden refs when its controls opened, null while they are closed. */
const hiddenAtEditStart = atom({ plugin: 'pr-review-queue', key: 'hiddenAtEditStart' } as const, NOT_EDITING, { shape: 'edit-2' })
const HIDDEN_KEY = 'hiddenRefs'
const EYE = ''
const EYE_CLOSED = ''
const choicesAtom = atom({ plugin: 'pr-review-queue', key: 'choices' } as const, {}, { shape: 'choices-2' })
const OFFER_TOOL = 'offer_choices'
/** The brackets around each choice button. */
const BRACKET_COLOR = '#87cefa'

/** Fraction of the background mixed into the foreground over one two-second cycle. */
const HOVER_FADE = [0.28, 0.24, 0.14, 0.04, 0, 0.04, 0.14, 0.24]
const HOVER_TONES: Record<string, [number, number]> = {
  // Claude Code's dark and light foregrounds for the Text colors this queue draws.
  text: [0xffffff, 0x000000],
  inactive: [0x999999, 0x666666],
  warning: [0xffc107, 0x966c1e],
  suggestion: [0xb1b9f9, 0x5769f7],
  claude: [0xd77757, 0xd77757],
  success: [0x4eba65, 0x2c7a39],
  error: [0xff6b80, 0xab2b3f],
  [BRACKET_COLOR]: [0x87cefa, 0x87cefa],
}

function hoverPalette(theme: unknown): Record<string, string[]> | null {
  // Other themes supply their own colors, including the ANSI and colorblind palettes.
  if (theme !== undefined && theme !== 'dark' && theme !== 'light') return null
  const light = theme === 'light'
  const background = light ? 255 : 0
  return Object.fromEntries(Object.entries(HOVER_TONES).map(([tone, pair]) => {
    const rgb = pair[light ? 1 : 0]
    const channels = [rgb >>> 16, (rgb >>> 8) & 255, rgb & 255]
    const ramp = HOVER_FADE.map(fade => '#' + channels.map(channel =>
      Math.round(channel + (background - channel) * fade).toString(16).padStart(2, '0'),
    ).join(''))
    return [tone, ramp]
  }))
}
/** The most buttons one pull request shows. */
const MAX_CHOICES = 5
/**
 * The glyphs a choice button can show, each with the meaning it usually
 * carries. The agent picks the glyphs that fit what it is asking and writes
 * what each button does, so a meaning here is a convention, not a rule. A glyph
 * marked wide is drawn by most fonts across two cells while the terminal gives
 * it one, so a plain space follows it for the glyph to spill into.
 */
const PALETTE: Record<string, { color?: string; isWide?: boolean; means: string }> = {
  '✓': { color: 'success', means: 'approve' },
  '🗩': { isWide: true, means: 'comment' },
  '🗈': { isWide: true, means: 'suggested changes' },
  '⊘': { color: 'error', means: 'request changes' },
}
const MAX_GLYPHS = 2

/** A button's glyphs, read from what the agent passed; undefined when any is outside the palette. */
function glyphsOf(text: string): string[] | undefined {
  // Variation selectors ask for text or emoji presentation and are not glyphs of their own.
  const glyphs = Array.from(text.replace(/[\uFE0E\uFE0F\s]/g, ''))
  return glyphs.length > 0 && glyphs.length <= MAX_GLYPHS && glyphs.every(g => g in PALETTE) ? glyphs : undefined
}

/** The columns one choice button takes: its brackets, its glyphs, and the space after a wide one. */
function widthOf(choice: Choice): number {
  return 2 + (glyphsOf(choice.glyph) ?? []).reduce((n, g) => n + (PALETTE[g]!.isWide ? 2 : 1), 0)
}

/** Keep rows in queue order, including previously hidden PRs that need a slot for restoring. */
function layoutOf<T extends QueueItem | MineItem>(items: T[], hiddenRefs: ReadonlySet<string>, hiddenOnOpen: readonly string[] | null) {
  const visible = items.filter(item => !hiddenRefs.has(refOf(item)))
  const eligible = hiddenOnOpen === null ? visible : items
  let rows = eligible.slice(0, MAX_ROWS)
  if (eligible.length > MAX_ROWS && hiddenOnOpen?.length) {
    // Use the opening selection so toggling an eye never moves its row under the pointer.
    const priority = new Set(hiddenOnOpen)
    const selected = new Set(eligible.filter(item => priority.has(refOf(item))).slice(0, MAX_ROWS))
    for (const item of eligible) {
      if (selected.size === MAX_ROWS) break
      selected.add(item)
    }
    rows = eligible.filter(item => selected.has(item))
  }
  return { visible, rows, notShown: eligible.length - rows.length }
}

/** Drops one pull request's choice buttons. */
async function clearChoices($: EngineInterface, refs: readonly string[]): Promise<void> {
  await update($, choicesAtom, all =>
    refs.some(ref => ref in all) ? Object.fromEntries(Object.entries(all).filter(([ref]) => !refs.includes(ref))) : all,
  )
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const REF_RE = /([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:#|\/pull\/)(\d+)/g

function refOf(item: { repo: string; number: number }): string {
  return `${item.repo}#${item.number}`
}

function repoOf(raw: any): string {
  if (typeof raw?.repo === 'string') return raw.repo
  const r = raw?.repo ?? raw?.repository
  return String(r?.full_name ?? r?.nameWithOwner ?? '')
}

function parseItems(list: unknown): QueueItem[] {
  if (!Array.isArray(list)) return []
  const items: QueueItem[] = []
  for (const raw of list as any[]) {
    const repo = repoOf(raw)
    const number = Number(raw?.number)
    if (!REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) continue
    const kind = raw?.kind === 'new' || raw?.kind === 're_review' ? raw.kind : 'unknown'
    items.push({ repo, number, title: String(raw?.title ?? ''), kind })
  }
  return items
}

/** Every `owner/repo#N` or `owner/repo/pull/N` in a text, as `owner/repo#N`. */
function refsIn(text: string): string[] {
  return Array.from(text.matchAll(REF_RE), m => `${m[1]}#${m[2]}`)
}

const API_REVIEW_RE = /repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pulls\/(\d+)\/reviews(?![\/\w])/

/**
 * The refs a shell command posted a review to: `gh pr review N --repo
 * owner/repo` with `--approve`, `--request-changes` or `--comment`, or a `gh
 * api` POST to `repos/owner/repo/pulls/N/reviews`, the way a review with inline
 * comments is posted. A `gh api` call sends a POST when it names the method or
 * carries a field or an input file.
 */
function postedRefs(command: string): string[] {
  const refs: string[] = []
  for (const part of command.split(/&&|\|\||;|\n/)) {
    if (/\bgh\s+pr\s+review\b/.test(part) && /--(approve|request-changes|comment)\b|\s-[arc]\b/.test(part)) {
      const repo = part.match(/(?:--repo|-R)[\s=]+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/)?.[1]
      const number = part.match(/\bgh\s+pr\s+review\s+(?:-\S+\s+\S+\s+)*?(\d+)\b/)?.[1]
      if (repo && number) refs.push(`${repo}#${number}`)
      continue
    }
    const api = /\bgh\s+api\b/.test(part) ? part.match(API_REVIEW_RE) : null
    const isPost =
      /(?:-X|--method)[\s=]+['"]?POST\b/i.test(part) ||
      (!/(?:-X|--method)[\s=]+['"]?(?:GET|PUT|PATCH|DELETE)\b/i.test(part) && /\s(?:-f|-F|--field|--raw-field|--input)[\s=]/.test(part))
    if (api && isPost) refs.push(`${api[1]}#${api[2]}`)
  }
  return refs
}

/** Cuts text to at most `width` characters, ending in an ellipsis when cut. */
function fit(text: string, width: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  if (width <= 0) return ''
  return chars.length <= width ? chars.join('') : chars.slice(0, Math.max(0, width - 1)).join('') + '…'
}

/** The dot's color: its status, and for a running review what its subagent is doing. */
function markerColor(state: ReviewStatus | undefined, doing: Activity | undefined, tick: number): string {
  switch (state) {
    case 'starting':
      return 'warning'
    case 'running':
      return (doing === 'out' ? OUT_COLORS : IN_COLORS)[tick % IN_COLORS.length]!
    case 'done':
      return 'success'
    case 'failed':
      return 'error'
    case 'posted':
      return 'suggestion'
    default:
      return 'inactive'
  }
}

type Config = {
  aidPath: string
  owner: string
  workspace: string
  reviewCommand: string
  addressCommand: string
  refreshMinutes: number
}

/** The refresh interval in minutes, held between the bounds; the default when unset or not a number. */
function minutesOf(value: unknown): number {
  const minutes = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return DEFAULT_REFRESH_MINUTES
  return Math.min(MAX_REFRESH_MINUTES, Math.max(MIN_REFRESH_MINUTES, minutes))
}

/** How long a fetched result stays fresh, from the refreshMinutes option. */
function pollMs(): number {
  return config.refreshMinutes * 60 * 1000
}

function configOf(options: Record<string, unknown> | undefined): Config {
  const text = (key: string, fallback: string) => {
    const value = options?.[key]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  }
  return {
    aidPath: text('aidPath', 'AID.review-queue'),
    owner: text('owner', ''),
    workspace: text('workspace', ''),
    reviewCommand: text('reviewCommand', 'pr-review-queue:review').replace(/^\//, ''),
    addressCommand: text('addressCommand', 'pr-review-queue:address').replace(/^\//, ''),
    refreshMinutes: minutesOf(options?.refreshMinutes),
  }
}

/**
 * The AID.review-queue command line for the configured owner and workspace. The
 * all scope names no owner and a workspace with no git remote, so AID searches
 * every repository. The repo scope names the owner of the workspace's repository.
 */
function queueArgv(config: Config, scope: Scope = 'org', repo?: string): string[] {
  if (scope === 'all') return [config.aidPath, '--json', '--workspace', '/']
  // The configured owner can differ from the workspace repository's, as in a fork.
  if (scope === 'repo' && repo) return [config.aidPath, '--json', '--owner', repo.split('/')[0]!]
  const argv = [config.aidPath, '--json']
  if (config.owner) argv.push('--owner', config.owner)
  if (config.workspace) argv.push('--workspace', config.workspace)
  return argv
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)

/** A directory as the scopes file can name it: absolute, with ~ for the home directory and any trailing slash dropped. */
function absoluteDir(dir: string, home: string): string {
  const full = dir === '~' || dir.startsWith('~/') ? home + dir.slice(1) : dir
  return full.replace(/(?<=.)\/+$/, '')
}

/** The scopes file's own key for a directory, however it spells it. */
function keyForDir(directories: Json, dir: string, home: string): string | undefined {
  return Object.keys(directories).find(key => absoluteDir(key, home) === absoluteDir(dir, home))
}

/**
 * Each list's scope for a directory: the directory's own, then the file's
 * default, then org. A value that is not a scope is skipped and reported.
 */
function scopesFor(file: Json, dir: string, home: string): { scopes: Scopes; problem?: string } {
  const directories = isObject(file.directories) ? file.directories : {}
  const key = keyForDir(directories, dir, home)
  let problem = file.directories === undefined || isObject(file.directories) ? undefined : 'directories is not an object'
  const scopeOf = (list: keyof Scopes): Scope => {
    for (const [name, entry] of [[key, key === undefined ? undefined : directories[key]], ['default', file.default]] as const) {
      const value = isObject(entry) ? entry[list] : undefined
      if (value === 'repo' || value === 'org' || value === 'all') return value
      if (value !== undefined) problem ??= `${name} has ${list} set to ${JSON.stringify(value)}, which is not repo, org or all`
    }
    return 'org'
  }
  return { scopes: { reviews: scopeOf('reviews'), mine: scopeOf('mine') }, problem }
}

/** The owner/repo a git remote URL names on GitHub, or undefined. */
export function repoOfRemote(url: string): string | undefined {
  const m = url.trim().match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/)
  return m && REPO_RE.test(m[1]!) ? m[1] : undefined
}

/** A 32-bit FNV-1a hash in hex, enough to name one cache file per query. */
function hashOf(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h >>> 0).toString(16).padStart(8, '0')
}

type ListName = keyof Lists
const LISTS: readonly ListName[] = ['reviews', 'mine']
type ResultOf = { reviews: Queue; mine: Mine }

/** Moves a held claim's time forward, so a long check keeps it. */
type Renew = () => Promise<void>

/** What one list asks GitHub for: what names it, and how to run it. */
type Query<L extends ListName> = {
  id: unknown[]
  fetch: (renew: Renew) => Promise<ResultOf[L]>
  /** Narrows a shared result to what this session's scope shows. */
  show?: (result: ResultOf[L]) => ResultOf[L]
}
/** A list's query, or why it has none. */
type Plan<L extends ListName> = Query<L> | { error: string }

/** What AID reports it would search for a command line, or undefined when it does not say. */
type Asked = { owners?: string[]; query?: string } | undefined
type Ask = (argv: string[]) => Promise<Asked>

/**
 * The name of the file that every session running the same query shares. It
 * covers the exact search sent to GitHub, never the session's directory or the
 * other list, so sessions in different repositories of one owner share an updater.
 * The variables gh reads to pick the GitHub account and host are part of it, so
 * sessions signed in differently never share a result. They reach the file name
 * only through the hash.
 */
async function keyOf($: EngineInterface, list: ListName, id: unknown[]): Promise<string> {
  return `${list}-${hashOf(JSON.stringify([id, await identityOf($)]))}`
}

async function identityOf($: EngineInterface): Promise<(string | undefined)[]> {
  return [
    await $.env.get('GH_TOKEN'),
    await $.env.get('GITHUB_TOKEN'),
    await $.env.get('GH_HOST'),
    await $.env.get('GH_CONFIG_DIR'),
  ]
}

/** The name v0.9.0 gave this session's query, which covered both lists, to recognize what it hid. */
async function oldKeyOf($: EngineInterface): Promise<string> {
  return hashOf(JSON.stringify([queueArgv(config), config.workspace || sessionCwd, await identityOf($), scopes]))
}

/** The shared result's file, or undefined when neither XDG_CACHE_HOME nor HOME is set. */
async function cachePathOf($: EngineInterface, key: string): Promise<string | undefined> {
  const base = (await $.env.get('XDG_CACHE_HOME')) || ((h => (h ? `${h}/.cache` : undefined))(await $.env.get('HOME')))
  return base ? `${base}/pr-review-queue/${key}.json` : undefined
}

/** What sessions asking for the same data share: the last result and who is fetching the next one. */
type Shared = { fetchedAt?: number; result?: Queue | Mine; claimedBy?: string; claimedAt?: number }

/** This session's place in one list's shared result. */
type Feed = {
  /** The name of the list's shared file, empty until the first check. */
  key: string
  /** When the result on screen was fetched, 0 for none. */
  lastSeen: number
  /** Bumped when the list's scope or switch changes, so a check that started before is not shown. */
  gen: number
  unreadableSince?: number
}

let config: Config = configOf(undefined)
/** Each list's scope in this session; the scopes atom mirrors it for drawing. */
let scopes: Scopes = DEFAULT_SCOPES
/** What the scopes file last gave this directory, so only a change to the file replaces a scope picked here. */
let fileScopes: Scopes | undefined
/** The last problem reported with the scopes file, so it is reported once. */
let fileProblem: string | undefined
/** This session's last save to the scopes file, which the next waits for so the last scope picked is the one kept. */
let saving: Promise<void> = Promise.resolve()
/** Which lists are on; the lists atom mirrors it for drawing and keeps it across a hot reload. */
let lists: Lists = NO_LISTS
/** The session's working directory, which the repo scope reads its repository from. */
let sessionCwd = ''
/** The workspace's repository: undefined until read, null where there is none. */
let workspaceRepo: string | null | undefined
/** Set when a check is asked for while one runs, so another runs after it. */
let tickAgain = false
let timer: { cancel: () => void } | undefined
const feeds: Record<ListName, Feed> = {
  reviews: { key: '', lastSeen: 0, gen: 0 },
  mine: { key: '', lastSeen: 0, gen: 0 },
}
/** Set once the shared files cannot be written, so this session checks on its own. */
let isCacheBroken = false
let isTicking = false
let pulse: { cancel: () => void } | undefined
let reconcileOnPulse = false
let hoverColors: ReturnType<typeof hoverPalette> | undefined
const holder = Math.random().toString(36).slice(2)

/** The shared file's content: `{}` when absent, undefined when it does not parse (mid-write, or left truncated). */
async function readShared($: EngineInterface, path: string): Promise<Shared | undefined> {
  try {
    if (!(await $.fs.exists(path))) return {}
    const data = JSON.parse(await $.fs.read(path))
    return data && typeof data === 'object' ? (data as Shared) : {}
  } catch {
    return undefined
  }
}

/**
 * The hidden list as stored. An entry from before queries were recorded is a
 * bare ref, read with an empty query so any session's complete check may
 * forget it, as every session could before.
 */
function entriesOf(stored: unknown): HiddenEntry[] {
  if (!Array.isArray(stored)) return []
  return stored.flatMap((entry: any): HiddenEntry[] =>
    typeof entry === 'string'
      ? [{ ref: entry, query: '' }]
      : typeof entry?.ref === 'string' && typeof entry?.query === 'string'
        ? [{ ref: entry.ref, query: entry.query }]
        : [],
  )
}

/** Reads the hidden pull requests from the store, which every session shares. */
async function loadHidden($: EngineInterface): Promise<void> {
  // A store that cannot be read keeps the list this session already has.
  const stored = await $.store.get(HIDDEN_KEY).catch(() => undefined)
  if (stored === undefined) return
  const entries = entriesOf(stored)
  await update($, hiddenAtom, all => (JSON.stringify(all) === JSON.stringify(entries) ? all : entries))
}

async function saveHidden($: EngineInterface, entries: HiddenEntry[]): Promise<void> {
  await $.store.set(HIDDEN_KEY, entries)
  await update($, hiddenAtom, () => entries)
}

/**
 * Hides or restores one pull request in every session. Hiding records the
 * list's shared file beside the ref, so only a check of that data forgets it.
 * Restoring drops the ref for every one.
 */
async function setHidden($: EngineInterface, list: ListName, ref: string, isHidden: boolean): Promise<void> {
  const before = entriesOf(await $.store.get(HIDDEN_KEY))
  if (!isHidden) return saveHidden($, before.filter(entry => entry.ref !== ref))
  const query = feeds[list].key
  await saveHidden($, [...before.filter(entry => entry.ref !== ref || entry.query !== query), { ref, query }])
}

async function tick($: EngineInterface): Promise<void> {
  await loadHidden($)
  await loadScopes($)
  await reconcile($)
  await syncPulse($)
  // A fetch can outlast TICK_MS, and the claim already names this session, so
  // a second check started meanwhile would fetch again. A check asked for
  // meanwhile, such as after a scope change, runs once this one ends.
  if (isTicking) {
    tickAgain = true
    return
  }
  isTicking = true
  try {
    // Both lists can ask AID the same thing, which one dry run answers.
    const asked = new Map<string, Promise<Asked>>()
    const ask: Ask = argv => {
      const line = argv.join('\0')
      if (!asked.has(line)) asked.set(line, dryRun($, argv))
      return asked.get(line)!
    }
    for (const list of LISTS) if (lists[list]) await check($, list, ask)
  } finally {
    isTicking = false
    if (tickAgain) {
      tickAgain = false
      void tick($)
    }
  }
}

/** Works out what a list asks for now, then shows the newest shared result of it, fetching one when it is due. */
async function check<L extends ListName>($: EngineInterface, list: L, ask: Ask): Promise<void> {
  const feed = feeds[list]
  const gen = feed.gen
  const plan = (await (list === 'reviews' ? planReviews($, scopes.reviews, ask) : planMine($, scopes.mine, ask))) as Plan<L>
  const key = 'error' in plan ? '' : await keyOf($, list, plan.id)
  const path = isCacheBroken || 'error' in plan ? undefined : await cachePathOf($, key)
  if (gen !== feed.gen) return
  if ('error' in plan) {
    // The error replaces the result on screen, so that result is shown again once the query can be made.
    feed.lastSeen = 0
    return apply($, list, { kind: 'error', reason: plan.error })
  }
  if (key !== feed.key) {
    // The query changed, such as after the origin remote did, so the result on screen is the old one's.
    feed.key = key
    feed.lastSeen = 0
    feed.unreadableSince = undefined
  }
  if (path === undefined) return poll($, list, plan)
  try {
    await share($, list, path, plan)
  } catch (err) {
    // A cache directory this session cannot write leaves it checking on its own.
    const detail = err instanceof Error ? err.message.slice(0, 80) : 'unknown error'
    isCacheBroken = true
    void $.ui.toast(`The PR review queue cannot use its shared cache (${detail}), so this session checks on its own.`)
    await poll($, list, plan)
  }
}

/**
 * One look at a list's shared file. A session uses a result younger than the
 * refresh interval that any session fetched. When the result is older, one
 * session claims the fetch and the rest keep showing the old result until the
 * new one lands. The claim is a write followed by a read-back, so two sessions
 * that claim at the same moment can both fetch once, which costs one extra
 * check and nothing else.
 */
async function share<L extends ListName>($: EngineInterface, list: L, path: string, query: Query<L>): Promise<void> {
  const feed = feeds[list]
  const gen = feed.gen
  const now = await $.clock.now()
  let shared = await readShared($, path)
  if (shared === undefined) {
    // Another session may be mid-write, so wait a while. A file that still does
    // not parse after that was left truncated, and this session writes over it.
    feed.unreadableSince ??= now
    if (now - feed.unreadableSince < UNREADABLE_MS) return
    shared = {}
  }
  feed.unreadableSince = undefined
  if (shared.result && now - (shared.fetchedAt ?? 0) < pollMs()) {
    if (shared.fetchedAt !== feed.lastSeen && gen === feed.gen) {
      feed.lastSeen = shared.fetchedAt ?? 0
      await apply($, list, shared.result as ResultOf[L], query.show)
    }
    return
  }
  if (shared.claimedBy && shared.claimedBy !== holder && now - (shared.claimedAt ?? 0) < CLAIM_MS) return
  await $.fs.write(path, JSON.stringify({ ...shared, claimedBy: holder, claimedAt: now }))
  await $.clock.sleep(CLAIM_SETTLE_MS)
  if ((await readShared($, path))?.claimedBy !== holder) return
  const result = await query.fetch(() => renewClaim($, path))
  const fetchedAt = await $.clock.now()
  // A session that took the claim over owns the next write, so this result is only shown here.
  if ((await readShared($, path))?.claimedBy === holder) {
    await $.fs.write(path, JSON.stringify({ fetchedAt, result } satisfies Shared))
  }
  // The scope or switch changed during the fetch, so its result belongs to the old query's file alone.
  if (gen !== feed.gen) return
  feed.lastSeen = fetchedAt
  await apply($, list, result, query.show)
}

/**
 * A check with no shared file, used when neither XDG_CACHE_HOME nor HOME is
 * set or the cache cannot be written. It runs at most once per refresh interval,
 * though the timer fires every TICK_MS.
 */
async function poll<L extends ListName>($: EngineInterface, list: L, query: Query<L>): Promise<void> {
  const feed = feeds[list]
  const now = await $.clock.now()
  if (feed.lastSeen !== 0 && now - feed.lastSeen < pollMs()) return
  feed.lastSeen = now
  const gen = feed.gen
  const result = await query.fetch(async () => {})
  if (gen === feed.gen) await apply($, list, result, query.show)
}

/** The review list's query, as AID reports it: every repository, or the owners it infers or is given. */
async function planReviews($: EngineInterface, scope: Scope, ask: Ask): Promise<Plan<'reviews'>> {
  const repo = scope === 'repo' ? await workspaceRepoOf($) : undefined
  if (repo === null) return { error: NO_REPO }
  const argv = queueArgv(config, scope, repo)
  const query = (await ask(argv))?.query
  // When AID does not report its query, only sessions in the same directory are known to run the same one.
  const what = query ? termsOf(query) : ['directory', ...argv, config.workspace || sessionCwd]
  return {
    id: [config.aidPath, ...what],
    fetch: () => fetchQueue($, argv),
    // AID searches whole owners, so the repo scope shows only the workspace's repository of them.
    show: repo ? result => onlyRepo(result, repo) : undefined,
  }
}

/** The My PRs query, over the same choice of repositories. No filter searches every repository. */
async function planMine($: EngineInterface, scope: Scope, ask: Ask): Promise<Plan<'mine'>> {
  let filters: string[] = []
  if (scope === 'repo') {
    const repo = await workspaceRepoOf($)
    if (!repo) return { error: NO_REPO }
    filters = [`repo:${repo}`]
  } else if (scope === 'org') {
    const owners = (await ask(queueArgv(config, 'org')))?.owners
    if (owners === undefined) return { error: 'the review queue check did not report its owners' }
    filters = owners.map(o => `user:${o}`)
  }
  return { id: termsOf(mineSearch(filters)), fetch: renew => fetchMine($, filters, renew) }
}

/** A search's terms in one order and case, so the same search always makes the same key. */
const termsOf = (search: string): string[] => search.toLowerCase().split(/\s+/).filter(Boolean).sort()

/** A review queue with only one repository's pull requests. */
function onlyRepo(result: Queue, repo: string): Queue {
  if (result.kind !== 'ok') return result
  const items = result.items.filter(item => item.repo.toLowerCase() === repo.toLowerCase())
  return {
    ...result,
    total: items.length,
    isNew: items.filter(item => item.kind === 'new').length,
    reReview: items.filter(item => item.kind === 're_review').length,
    items,
  }
}

const NO_REPO = 'the workspace has no GitHub repository'

/** The workspace's owner/repo from its origin remote, read once per session. */
async function workspaceRepoOf($: EngineInterface): Promise<string | null> {
  if (workspaceRepo !== undefined) return workspaceRepo
  const cwd = config.workspace || sessionCwd || undefined
  const run = await $.process.run(['git', 'remote', 'get-url', 'origin'], { cwd, timeoutMs: 10_000 }).catch(() => undefined)
  workspaceRepo = (run?.exitCode === 0 && repoOfRemote(run.stdout)) || null
  return workspaceRepo
}

/** The search AID would run for a command line, from a dry run, which contacts no one. */
async function dryRun($: EngineInterface, argv: string[]): Promise<Asked> {
  const [aid, ...rest] = argv
  const run = await $.process.run([aid!, '--dry-run', ...rest], { timeoutMs: 30_000 }).catch(() => undefined)
  try {
    const { owners, query } = JSON.parse(run?.stdout ?? '')?.scope ?? {}
    return {
      owners: Array.isArray(owners) ? owners.filter((o: unknown): o is string => typeof o === 'string' && OWNER_RE.test(o)) : undefined,
      query: typeof query === 'string' && query.trim() ? query : undefined,
    }
  } catch {
    return undefined
  }
}

/** Drops what a list was doing, so its next check starts over and one still running is not shown. */
function restart(list: ListName): void {
  feeds[list].gen++
  feeds[list].lastSeen = 0
}

/**
 * Sets one list's scope in this session and for its directory in the scopes
 * file, then checks again at once. Picking the scope in use only saves it, so a
 * later change to the file's default leaves this directory alone. The scope is part of the query, so the new result has its own shared file.
 */
async function setScope($: EngineInterface, list: ListName, scope: Scope): Promise<void> {
  const save = () => (saving = saving.then(() => saveScope($, list, scope)))
  if (scopes[list] === scope) return save()
  scopes = { ...scopes, [list]: scope }
  restart(list)
  await update($, scopesAtom, () => scopes)
  await clearList($, list)
  await save()
  void tick($)
}

/** Turns one list on or off, or both when none is named; no argument toggles. Returns what to tell the person. */
async function switchLists($: EngineInterface, list: ListName | undefined, args: string, usage: string): Promise<string> {
  const to = args.trim().toLowerCase()
  if (to !== '' && to !== 'on' && to !== 'off') return `Usage: ${usage}. Nothing changed.`
  const wanted = to === '' ? !(list ? lists[list] : isAnyOn(lists)) : to === 'on'
  await setLists($, list ? { ...lists, [list]: wanted } : { reviews: wanted, mine: wanted })
  if (!isAnyOn(lists)) return 'The PR review queue is off.'
  const every = config.refreshMinutes === 1 ? 'minute' : `${config.refreshMinutes} minutes`
  if (lists.reviews && lists.mine) return `The PR review queue is on. It checks your review queue every ${every}.`
  const [shown, notShown] = lists.reviews ? ['Reviews waiting', 'My PRs'] : ['My PRs', 'Reviews waiting']
  return `${shown} is on and ${notShown} is off. The queue checks every ${every}.`
}

/** Shows the hidden pull requests `args` names again, or all of them when it is blank. Returns what to tell the person. */
async function unhide($: EngineInterface, args: string, usage: string): Promise<string> {
  const named = new Set(refsIn(args).map(r => r.toLowerCase()))
  if (named.size === 0 && args.trim() !== '') return `Usage: ${usage}. Nothing changed.`
  const before = entriesOf(await $.store.get(HIDDEN_KEY))
  const after = named.size > 0 ? before.filter(entry => !named.has(entry.ref.toLowerCase())) : []
  await saveHidden($, after)
  // Two queries can hide the same pull request, so pull requests are counted, not entries.
  const count = new Set(before.map(entry => entry.ref)).size - new Set(after.map(entry => entry.ref)).size
  return count === 0 ? 'No hidden pull request matched.' : `${count} hidden pull request${count === 1 ? ' is' : 's are'} shown again.`
}

/** Empties a list on screen, so it reads as checking until its next result. */
async function clearList($: EngineInterface, list: ListName): Promise<void> {
  if (list === 'reviews') await update($, queue, () => null)
  else await update($, mine, () => null)
}

/** The scopes file, which the person can edit, and the home directory its ~ stands for. */
async function scopesFileOf($: EngineInterface): Promise<{ path?: string; home: string }> {
  const home = (await $.env.get('HOME')) ?? ''
  const base = (await $.env.get('XDG_CONFIG_HOME')) || (home && `${home}/.config`)
  return { path: base ? `${base}/pr-review-queue/config.json` : undefined, home }
}

/** The scopes file's content, `{}` when there is none. Throws when it is not a JSON object. */
async function readScopesFile($: EngineInterface, path: string): Promise<Json> {
  if (!(await $.fs.exists(path))) return {}
  let data: unknown
  try {
    data = JSON.parse(await $.fs.read(path))
  } catch {
    // Another session or an editor may be mid-write, so one more look decides.
    await $.clock.sleep(REREAD_MS)
    data = JSON.parse(await $.fs.read(path))
  }
  if (!isObject(data)) throw new Error('it is not a JSON object')
  return data
}

async function reportScopesFile($: EngineInterface, problem: string | undefined): Promise<void> {
  if (problem !== undefined && problem !== fileProblem) void $.ui.toast(`PR review queue config.json: ${problem}.`)
  fileProblem = problem
}

/**
 * Takes this directory's scopes from the scopes file when the file gives other
 * ones than it last did. A file that cannot be read keeps the current scopes.
 */
async function loadScopes($: EngineInterface): Promise<void> {
  const { path, home } = await scopesFileOf($)
  if (path === undefined) return
  let found: ReturnType<typeof scopesFor>
  try {
    found = scopesFor(await readScopesFile($, path), sessionCwd, home)
  } catch (err) {
    return reportScopesFile($, `it could not be read (${err instanceof Error ? err.message.slice(0, 80) : 'unknown error'})`)
  }
  await reportScopesFile($, found.problem)
  if (JSON.stringify(found.scopes) === JSON.stringify(fileScopes)) return
  fileScopes = found.scopes
  const changed = LISTS.filter(list => found.scopes[list] !== scopes[list])
  scopes = found.scopes
  changed.forEach(restart)
  await update($, scopesAtom, () => scopes)
  for (const list of changed) await clearList($, list)
}

/** The scopes file with one list's scope set for this directory, or the same object when it is set already. */
function withScope(file: Json, home: string, list: ListName, scope: Scope): Json {
  const directories = file.directories ?? {}
  if (!isObject(directories)) throw new Error('directories is not an object')
  const dir = absoluteDir(sessionCwd, home)
  const isInHome = home !== '' && (dir === home || dir.startsWith(`${home}/`))
  const key = keyForDir(directories, dir, home) ?? (isInHome ? `~${dir.slice(home.length)}` : dir)
  const entry = directories[key] ?? {}
  if (!isObject(entry)) throw new Error(`${key} is not an object`)
  return entry[list] === scope ? file : { ...file, directories: { ...directories, [key]: { ...entry, [list]: scope } } }
}

/**
 * Writes one list's scope for this directory, leaving the rest of the file as
 * the person has it. The write lands only on the version that was read, so when
 * another session changed the file first, its change is read and kept.
 */
async function saveScope($: EngineInterface, list: ListName, scope: Scope): Promise<void> {
  const { path, home } = await scopesFileOf($)
  try {
    if (path === undefined) throw new Error('neither XDG_CONFIG_HOME nor HOME is set')
    for (let i = 0; i < MAX_SAVES; i++) {
      // A versioned write refuses a link, such as one into a dotfiles repository, so it goes to where the link leads.
      const isThere = await $.fs.exists(path)
      const target = (isThere ? (await $.fs.stat(path, { resolve: true })).realPath : undefined) ?? path
      const version = isThere ? (await $.fs.stat(target)).version : 0
      if (version === undefined) throw new Error('its version is unknown')
      // A file that does not parse throws here, so a mistake in it is never written over.
      const file = await readScopesFile($, target)
      const next = withScope(file, home, list, scope)
      if (next === file) return
      const { isSet } = await $.fs.write(target, `${JSON.stringify(next, null, 2)}\n`, { ifVersion: version })
      if (isSet) return
    }
    throw new Error('other sessions kept changing it')
  } catch (err) {
    void $.ui.toast(`The scope applies to this session only, since config.json could not be saved (${err instanceof Error ? err.message.slice(0, 80) : 'unknown error'}).`)
  }
}

/** Opens one list's visibility and scope controls, given what is hidden now, or closes them with null. */
async function setEditing($: EngineInterface, list: ListName, hidden: string[] | null): Promise<void> {
  await update($, hiddenAtEditStart, all => ({ ...all, [list]: hidden }))
}

const isAnyOn = (ls: Lists): boolean => ls.reviews || ls.mine

/**
 * Turns each list on or off in this session. A list that goes off is neither
 * checked nor drawn, and with both off the session runs no checks at all.
 */
async function setLists($: EngineInterface, ls: Lists): Promise<void> {
  for (const list of LISTS) if (ls[list] !== lists[list]) restart(list)
  lists = ls
  await update($, listsAtom, () => ls)
  if (!ls.reviews) {
    await update($, queue, () => null)
    await update($, isExpanded, () => false)
    await setEditing($, 'reviews', null)
  }
  if (!ls.mine) {
    await update($, mine, () => null)
    await update($, isMineExpanded, () => false)
    await setEditing($, 'mine', null)
  }
  if (isAnyOn(ls)) startPolling($)
  else await stopPolling($)
}

/** Renews this session's claim on the shared file, unless another session holds it now. */
async function renewClaim($: EngineInterface, path: string): Promise<void> {
  const shared = await readShared($, path)
  if (shared?.claimedBy !== holder) return
  await $.fs.write(path, JSON.stringify({ ...shared, claimedAt: await $.clock.now() }))
}

async function fetchQueue($: EngineInterface, argv: string[]): Promise<Queue> {
  let result: Queue
  try {
    // Exit 3 still prints valid JSON, so the exit code is not checked here.
    const { stdout } = await $.process.run(argv, { timeoutMs: 120_000 })
    const data = JSON.parse(stdout)
    const status = data?.sources?.search?.status
    if (status !== 'ok') {
      result = { kind: 'error', reason: `search status is ${String(status)}` }
    } else {
      result = {
        kind: 'ok',
        total: Number(data.summary?.total ?? 0),
        isNew: Number(data.summary?.new ?? 0),
        reReview: Number(data.summary?.re_review ?? 0),
        isComplete: data.complete === true,
        items: parseItems(data.items),
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message.slice(0, 80) : 'the command failed'
    result = { kind: 'error', reason: `${config.aidPath} did not run (${detail})` }
  }
  return result
}

const OWNER_RE = /^[A-Za-z0-9_.-]+$/
/** The most of my pull requests one check lists, and the review threads read per pull request. */
const MAX_MINE = 25
const MAX_THREADS = 100
/** The most review texts one check sends to the model; the rest count as findings until a later check. */
const MAX_VERDICTS = 10
/** Review texts are cut to this many characters before the model reads them. */
const MAX_BODY = 4000
const VERDICTS_KEY = 'reviewVerdicts'
/** The most verdicts the store keeps, newest last. */
const MAX_STORED_VERDICTS = 500

const MINE_QUERY = `query($q: String!) {
  search(query: $q, type: ISSUE, first: ${MAX_MINE}) {
    issueCount
    nodes {
      ... on PullRequest {
        number title isDraft mergeable mergeStateStatus reviewDecision
        repository { nameWithOwner }
        author { login }
        commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
        reviews(last: 30) { totalCount nodes { id state submittedAt updatedAt author { __typename login } } }
        reviewThreads(last: ${MAX_THREADS}) {
          totalCount
          nodes { id isResolved isOutdated comments(first: 1) { nodes { author { login } } } }
        }
      }
    }
  }
}`

const BODIES_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequestReview { id body } } }`

const VERDICT_SCHEMA = {
  type: 'object',
  properties: { hasFindings: { type: 'boolean' } },
  required: ['hasFindings'],
  additionalProperties: false,
}

/** The search for my open pull requests that are not drafts, narrowed by the scope's user: or repo: filters. */
function mineSearch(filters: readonly string[]): string {
  return ['is:pr', 'is:open', 'draft:false', 'archived:false', 'author:@me', ...filters, 'sort:updated-desc'].join(' ')
}

async function ghGraphql($: EngineInterface, args: string[]): Promise<any> {
  const { exitCode, stdout, stderr } = await $.process.run(['gh', 'api', 'graphql', ...args], { timeoutMs: 60_000 })
  if (exitCode !== 0) throw new Error((stderr || stdout).trim().split('\n')[0] || `gh exited ${exitCode}`)
  return JSON.parse(stdout)
}

/**
 * Asks a small model whether one review's text asks the author for anything.
 * Undefined means the call gave no verdict, and the review counts as a finding.
 */
async function verdictOf($: EngineInterface, body: string): Promise<boolean | undefined> {
  const prompt = [
    'A reviewer left the review below on a pull request.',
    'Does it ask the author to change, fix, check or answer anything?',
    'Praise, approval, a summary of the change and a notice from a tool do not count.',
    'Reply with JSON only: {"hasFindings": true} or {"hasFindings": false}.',
    '',
    '<review>',
    body.slice(0, MAX_BODY),
    '</review>',
  ].join('\n')
  const reply = await $.model
    .complete({ model: 'haiku', prompt, effort: 'low', maxTokens: 64, schema: VERDICT_SCHEMA, timeoutMs: 30_000 })
    .catch(() => undefined)
  if (!reply?.isAnswered) return undefined
  const verdict = reply.text.match(/"hasFindings"\s*:\s*(true|false)/)?.[1]
  return verdict === undefined ? undefined : verdict === 'true'
}

/** Verdicts already given, by review id; the store shares them across sessions. */
async function loadVerdicts($: EngineInterface): Promise<Record<string, boolean>> {
  const stored = await $.store.get(VERDICTS_KEY).catch(() => undefined)
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...(stored as Record<string, boolean>) } : {}
}

/**
 * My open pull requests with their merge state and open review findings. A
 * finding is an unresolved review thread that is not outdated, a review that
 * requests changes, or a person's review submitted after the head commit whose
 * text a small model reads as asking for something. My own threads and
 * reviews never count, and neither does the text of a bot's review, whose
 * findings arrive as threads.
 */
async function fetchMine($: EngineInterface, filters: readonly string[], renew: Renew): Promise<Mine> {
  try {
    const data = await ghGraphql($, ['-f', `query=${MINE_QUERY}`, '-f', `q=${mineSearch(filters)}`])
    const search = data?.data?.search
    if (!search || !Array.isArray(search.nodes)) {
      return { kind: 'error', reason: String(data?.errors?.[0]?.message ?? 'GitHub sent no search result').slice(0, 80) }
    }
    const prs = (search.nodes as any[]).filter(pr => typeof pr?.number === 'number' && REPO_RE.test(String(pr?.repository?.nameWithOwner)))
    // Reviews whose text decides whether they count, by pull request. A verdict
    // is kept under the review's id and its last edit, so an edited review is read again.
    const candidates = new Map<any, { id: string; key: string }[]>()
    const found = new Map<any, string[]>()
    let isComplete = Number(search.issueCount ?? 0) <= prs.length
    for (const pr of prs) {
      const me = pr.author?.login
      const commit = pr.commits?.nodes?.[0]?.commit
      const headAt = Date.parse(commit?.committedDate ?? '') || 0
      const ids: string[] = []
      const threads = pr.reviewThreads?.nodes ?? []
      if (Number(pr.reviewThreads?.totalCount ?? 0) > threads.length) isComplete = false
      if (Number(pr.reviews?.totalCount ?? 0) > (pr.reviews?.nodes?.length ?? 0)) isComplete = false
      for (const t of threads) {
        if (!t?.isResolved && !t?.isOutdated && t?.comments?.nodes?.[0]?.author?.login !== me) ids.push(String(t.id))
      }
      const asked: { id: string; key: string }[] = []
      for (const r of pr.reviews?.nodes ?? []) {
        if (!r?.id || r.author?.login === me || (Date.parse(r.submittedAt ?? '') || 0) <= headAt) continue
        if (r.state === 'CHANGES_REQUESTED') ids.push(String(r.id))
        else if ((r.state === 'APPROVED' || r.state === 'COMMENTED') && r.author?.__typename === 'User') {
          asked.push({ id: String(r.id), key: `${r.id}@${r.updatedAt ?? r.submittedAt}` })
        }
      }
      found.set(pr, ids)
      candidates.set(pr, asked)
    }
    await renew()
    const verdicts = await loadVerdicts($)
    const unknown = new Map([...candidates.values()].flat().filter(c => !(c.key in verdicts)).map(c => [c.id, c.key]))
    if (unknown.size > 0) {
      const bodies = await ghGraphql($, ['-f', `query=${BODIES_QUERY}`, ...[...unknown.keys()].flatMap(id => ['-f', `ids[]=${id}`])])
        .then(d => (Array.isArray(d?.data?.nodes) ? (d.data.nodes as any[]) : []))
        .catch(() => [])
      let asked = 0
      for (const node of bodies) {
        const key = typeof node?.id === 'string' ? unknown.get(node.id) : undefined
        if (key === undefined) continue
        const body = String(node.body ?? '').trim()
        if (body === '') {
          verdicts[key] = false
          continue
        }
        if (asked >= MAX_VERDICTS) continue
        asked++
        // Each model call can take a while, so the claim is renewed before it.
        await renew()
        const verdict = await verdictOf($, body)
        if (verdict !== undefined) verdicts[key] = verdict
      }
      const kept = Object.entries(verdicts).slice(-MAX_STORED_VERDICTS)
      await $.store.set(VERDICTS_KEY, Object.fromEntries(kept)).catch(() => undefined)
    }
    const items: MineItem[] = prs.map(pr => {
      // A review with no verdict yet counts, so the button shows until the model says otherwise.
      const ids = [...found.get(pr)!, ...candidates.get(pr)!.filter(c => verdicts[c.key] !== false).map(c => c.id)].sort()
      return {
        repo: String(pr.repository.nameWithOwner),
        number: pr.number,
        title: String(pr.title ?? ''),
        isDraft: pr.isDraft === true,
        mergeable: String(pr.mergeable ?? 'UNKNOWN'),
        mergeState: String(pr.mergeStateStatus ?? 'UNKNOWN'),
        reviewDecision: String(pr.reviewDecision ?? ''),
        checks: String(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? ''),
        findings: ids.length,
        findingsKey: ids.length === 0 ? '' : hashOf(ids.join(',')),
      }
    })
    return { kind: 'ok', total: Number(search.issueCount ?? items.length), isComplete, items }
  } catch (err) {
    const detail = err instanceof Error ? err.message.slice(0, 80) : 'unknown error'
    return { kind: 'error', reason: `gh did not answer (${detail})` }
  }
}

/**
 * One word or two for whether a pull request can merge, and its color. Each
 * blocker is named before the next, so a pull request with conflicts reads
 * conflicts whatever its checks say.
 */
export function mergeStatusOf(item: MineItem): { label: string; tone: string } {
  if (item.isDraft) return { label: 'draft', tone: 'inactive' }
  if (item.mergeable === 'CONFLICTING' || item.mergeState === 'DIRTY') return { label: 'conflicts', tone: 'error' }
  if (item.checks === 'FAILURE' || item.checks === 'ERROR') return { label: 'CI failing', tone: 'error' }
  if (item.reviewDecision === 'CHANGES_REQUESTED') return { label: 'changes requested', tone: 'error' }
  if (item.checks === 'PENDING' || item.checks === 'EXPECTED') return { label: 'CI running', tone: 'warning' }
  if (item.reviewDecision === 'REVIEW_REQUIRED') return { label: 'needs approval', tone: 'warning' }
  if (item.mergeState === 'BEHIND') return { label: 'behind base', tone: 'warning' }
  if (item.mergeState === 'CLEAN' || item.mergeState === 'HAS_HOOKS' || item.mergeState === 'UNSTABLE') return { label: 'ready', tone: 'success' }
  if (item.mergeState === 'BLOCKED') return { label: 'blocked', tone: 'error' }
  return { label: 'checking', tone: 'inactive' }
}

/**
 * Shows one list's result in this session. A scope can show only part of a
 * shared result, but what left the list is judged by all of it.
 */
async function apply<L extends ListName>(
  $: EngineInterface,
  list: L,
  result: ResultOf[L],
  show: (result: ResultOf[L]) => ResultOf[L] = r => r,
): Promise<void> {
  // A check that finishes after the list was turned off is discarded.
  if (!lists[list]) return
  if (list === 'reviews') await update($, queue, () => show(result) as Queue)
  else await applyMine($, show(result) as Mine)
  if (result.kind === 'ok') {
    const listed = new Set(result.items.map(refOf))
    await update($, seenAtom, all => ({ ...all, [list]: [...listed] }))
    // A PR neither list shows drops its status, so a later re-request starts gray
    // again. A list that is off or failing was not looked at, so its last good result stands.
    const seen = await read($, seenAtom)
    const kept = new Set([...seen.reviews, ...seen.mine])
    await update($, statuses, all =>
      Object.fromEntries(Object.entries(all).filter(([ref]) => kept.has(ref))),
    )
    await update($, choicesAtom, all =>
      Object.keys(all).every(ref => kept.has(ref))
        ? all
        : Object.fromEntries(Object.entries(all).filter(([ref]) => kept.has(ref))),
    )
    if (result.isComplete) await forgetHidden($, list, listed)
  }
  await syncPulse($)
}

async function applyMine($: EngineInterface, result: Mine): Promise<void> {
  await update($, mine, () => result)
  if (result.kind !== 'ok') return
  const before = new Map(Object.entries(await read($, findingKeysAtom)))
  await update($, findingKeysAtom, () => Object.fromEntries(result.items.map(item => [refOf(item), item.findingsKey])))
  // A finished attempt at a pull request's findings is forgotten once its
  // findings change, so new findings show a fresh button and none show none.
  const status = await read($, statuses)
  for (const item of result.items) {
    const ref = refOf(item)
    const state = status[ref]
    if (state === undefined || state === 'starting' || state === 'running') continue
    if (item.findings === 0 || (before.has(ref) && before.get(ref) !== item.findingsKey)) await setStatus($, ref, undefined)
  }
}

/**
 * Forgets hidden pull requests that left a list (reviewed, merged, closed).
 * Only a complete result proves one is gone, and only for the data it covers:
 * another session's query lists other pull requests.
 */
async function forgetHidden($: EngineInterface, list: ListName, listed: ReadonlySet<string>): Promise<void> {
  const stored = await $.store.get(HIDDEN_KEY).catch(() => undefined)
  const before = stored === undefined ? await read($, hiddenAtom) : entriesOf(stored)
  const { key } = feeds[list]
  const isComplete = (r: Queue | Mine | null) => r?.kind === 'ok' && r.isComplete
  const isBoth = isComplete(await read($, queue)) && isComplete(await read($, mine))
  const oldKey = await oldKeyOf($)
  const after = before.flatMap((entry): HiddenEntry[] => {
    if (entry.query === key) return listed.has(entry.ref) ? [entry] : []
    if (LISTS.some(name => entry.query.startsWith(`${name}-`))) return [entry]
    // An entry from before each list had its own file joins the list that shows
    // it. One from this session's query, or with no query at all, is dropped
    // once neither list does.
    if (listed.has(entry.ref)) return [{ ref: entry.ref, query: key }]
    return isBoth && (entry.query === '' || entry.query === oldKey) ? [] : [entry]
  })
  if (JSON.stringify(after) !== JSON.stringify(before)) await saveHidden($, after)
}

function startPolling($: EngineInterface): void {
  timer?.cancel()
  void tick($)
  timer = $.clock.every(TICK_MS, () => void tick($))
}

async function stopPolling($: EngineInterface): Promise<void> {
  timer?.cancel()
  timer = undefined
  await syncPulse($)
}

/** Marks PRs whose review command just ran: yellow until a subagent picks them up. */
async function markStarting($: EngineInterface, refs: readonly string[]): Promise<void> {
  if (refs.length === 0) return
  await clearChoices($, refs)
  await update($, statuses, all => {
    const marked: Record<string, ReviewStatus> = { ...all }
    for (const ref of refs) marked[ref] = 'starting'
    return marked
  })
  await update($, commandTurns, all => Object.fromEntries(Object.entries(all).filter(([ref]) => !refs.includes(ref))))
}

async function setActivity($: EngineInterface, ref: string, doing: Activity): Promise<void> {
  await update($, activity, (all): Record<string, Activity> => (all[ref] === doing ? all : { ...all, [ref]: doing }))
}

/** Sets one PR's status, or clears it (gray) with undefined. */
async function setStatus($: EngineInterface, ref: string, status: ReviewStatus | undefined): Promise<void> {
  await update($, statuses, all => {
    const { [ref]: _, ...rest } = all
    return status === undefined ? rest : { ...rest, [ref]: status }
  })
}

/** Ends a reviewer's tracking and sets its PR's status from how the subagent ended. */
async function endReviewer($: EngineInterface, agentId: string, status: ReviewStatus | undefined): Promise<void> {
  const ref = (await read($, agents))[agentId]
  if (ref === undefined) return
  await update($, agents, all => Object.fromEntries(Object.entries(all).filter(([id]) => id !== agentId)))
  await update($, activity, all => Object.fromEntries(Object.entries(all).filter(([r]) => r !== ref)))
  if ((await read($, statuses))[ref] === 'running') await setStatus($, ref, status)
}

/**
 * Settles reviewers whose end no event reported, from the engine's agent list:
 * a finished one turns green, a failed one red, and a stopped or vanished one
 * gray, so it can be picked again.
 */
async function reconcile($: EngineInterface): Promise<void> {
  const tracked = Object.keys(await read($, agents))
  if (tracked.length === 0) return
  const list = await $.agent.list().catch(() => undefined)
  if (list === undefined) return
  for (const id of tracked) {
    const info = list.find(agent => agent.id === id)
    if (info === undefined || info.status === 'killed') await endReviewer($, id, undefined)
    else if (info.status === 'completed') await endReviewer($, id, 'done')
    else if (info.status === 'failed') await endReviewer($, id, 'failed')
  }
}

/** A single clock drives hover styles whenever the queue has controls, and tracks running reviews. */
async function syncPulse($: EngineInterface): Promise<void> {
  const isRunning = Object.values(await read($, statuses)).includes('running')
  const q = await read($, queue)
  const m = await read($, mine)
  const hasControls = (q?.kind === 'ok' && q.items.length > 0) || (m?.kind === 'ok' && m.items.length > 0)
  const needed = isRunning || hasControls
  reconcileOnPulse = isRunning
  if (needed && pulse === undefined) {
    let count = 0
    pulse = $.clock.every(PULSE_MS, () => {
      count++
      void update($, frame, n => n + 1)
      if (reconcileOnPulse && count % RECONCILE_FRAMES === 0) void reconcile($).then(() => syncPulse($))
    })
  } else if (!needed && pulse !== undefined) {
    pulse.cancel()
    pulse = undefined
  }
}

export const register: Register = (on, options) => {
  config = configOf(options as Record<string, unknown> | undefined)

  on('config.set', { key: 'theme' }, async (_, e, next) => {
    const result = await next(e)
    if (result.value !== undefined) hoverColors = hoverPalette(result.value)
    return result
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: COMMAND,
      description: 'Turn the PR review queue on or off (on, off, or no argument to toggle); put reviews or mine first to switch only the pull requests waiting on your review or only your own; unhide shows hidden pull requests again',
      argumentHint: '[on|off]',
    })
    await $.tool.register({
      name: OFFER_TOOL,
      description: [
        'Shows buttons on a pull request in the PR review queue for the next steps you are asking the person to choose between, such as after you draft a review and before you post anything.',
        `Each button shows one or two glyphs from this palette. The meanings are the usual ones; pick the glyphs that best fit each step, and combine two when a step does both (for example ✓🗩 for approving with comments):`,
        ...Object.entries(PALETTE).map(([g, p]) => `${g}: ${p.means}`),
        `Give each button an action: the instruction a press sends you as the person's own message, naming the pull request, such as "Approve owner/repo#N and post the drafted nits as comments." Offer at most ${MAX_CHOICES} buttons, recommended first.`,
        'After calling this tool, end your reply with one sentence that names your recommended button by its glyph, such as "If you want me to approve the pull request, select ✓, or tell me what to do otherwise." Never ask the person to type a trigger word.',
      ].join('\n'),
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'The pull request, as owner/repo#N.' },
          choices: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_CHOICES,
            items: {
              type: 'object',
              properties: {
                glyph: { type: 'string', description: `One or two glyphs from: ${Object.keys(PALETTE).join(' ')}` },
                action: { type: 'string', description: "What a press asks you to do, in the person's words." },
              },
              required: ['glyph', 'action'],
            },
          },
        },
        required: ['ref', 'choices'],
      },
      isDeferred: false,
    })
    sessionCwd = started.cwd
    workspaceRepo = undefined
    scopes = DEFAULT_SCOPES
    fileScopes = undefined
    await loadScopes($).catch(() => undefined)
    await update($, scopesAtom, () => scopes)
    lists = await read($, listsAtom)
    isCacheBroken = false
    LISTS.forEach(restart)
    // Each session starts off. A hot reload runs this again with the session's
    // state kept, so a queue that was on keeps checking.
    if (isAnyOn(lists)) startPolling($)
    return started
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const [first, ...rest] = e.args.trim().split(/\s+/)
    const word = first?.toLowerCase()
    const usage = `/${COMMAND} [reviews|mine] [on|off], or /${COMMAND} unhide [owner/repo#N]`
    if (word === 'unhide') return { text: await unhide($, rest.join(' '), usage) }
    // `reviews` or `mine` first switches that list alone; otherwise both switch together.
    return { text: word === 'reviews' || word === 'mine' ? await switchLists($, word, rest.join(' '), usage) : await switchLists($, undefined, e.args, usage) }
  })
  for (const list of LISTS) {
    on('command.run', { command: LIST_COMMANDS[list] }, async ($, e) => ({
      text: await switchLists($, list, e.args, `/${LIST_COMMANDS[list]} [on|off]`),
    }))
  }
  on('command.run', { command: UNHIDE_COMMAND }, async ($, e) => ({
    text: await unhide($, e.args, `/${UNHIDE_COMMAND} [owner/repo#N]`),
  }))

  // A review started from the queue or typed by hand marks its PRs yellow.
  on('command.run', async ($, e, next) => {
    if (e.command === config.reviewCommand || e.command === config.addressCommand) await markStarting($, refsIn(e.args))
    return next(e)
  })

  // The main turn that runs the review command names its PR in its prompt.
  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    if (e.agentId !== undefined) return started
    const starting = Object.entries(await read($, statuses))
      .filter(([, status]) => status === 'starting')
      .map(([ref]) => ref)
    const named = new Set(refsIn(e.text))
    const bound = new Set(Object.keys(await read($, commandTurns)))
    const refs = starting.filter(ref => named.has(ref) && !bound.has(ref))
    if (refs.length > 0) {
      await update($, commandTurns, all => ({ ...all, ...Object.fromEntries(refs.map(ref => [ref, e.turnId])) }))
    }
    return started
  })

  // A subagent whose prompt names a starting PR is that PR's reviewer.
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (!started.agentId) return started
    const status = await read($, statuses)
    const named = new Set(refsIn(e.prompt))
    const ref = Object.keys(status).find(r => named.has(r) && status[r] === 'starting')
    if (ref) {
      const id = started.agentId
      await update($, agents, all => ({ ...all, [id]: ref }))
      await setActivity($, ref, 'in')
      await setStatus($, ref, 'running')
      await syncPulse($)
    }
    return started
  })

  // A reviewer's step: the model reads its input until the first piece arrives, then writes.
  on('turn.step', async function* ($, e, next) {
    const ref = e.agentId === undefined ? undefined : (await read($, agents))[e.agentId]
    if (ref === undefined) return yield* next(e)
    await setActivity($, ref, 'in')
    let isWriting = false
    const stream = next(e)
    for await (const chunk of stream) {
      if (!isWriting && chunk.kind !== 'engine') {
        isWriting = true
        await setActivity($, ref, 'out')
      }
      yield chunk
    }
    return await stream.result
  })

  // How a turn ended settles the PR it was reviewing.
  on('turn.complete', async ($, e, next) => {
    const id = e.agentId
    const status = e.reason === 'answer' ? 'done' : e.reason === 'aborted' ? undefined : 'failed'
    if (id !== undefined) {
      await endReviewer($, id, status)
    } else {
      // The command's own turn ended before any subagent took the review: it was
      // stopped, it failed, or the model reviewed in the main conversation.
      const turns = await read($, commandTurns)
      const refs = Object.keys(turns).filter(ref => turns[ref] === e.turnId)
      for (const ref of refs) {
        if ((await read($, statuses))[ref] === 'starting') await setStatus($, ref, status)
      }
      if (refs.length > 0) {
        await update($, commandTurns, all => Object.fromEntries(Object.entries(all).filter(([ref]) => !refs.includes(ref))))
      }
    }
    await syncPulse($)
    return next(e)
  })

  // A reviewer running a tool waits on input, so its dot pulses blue.
  on('tool.call', async ($, e, next) => {
    const ref = e.agentId === undefined ? undefined : (await read($, agents))[e.agentId]
    if (ref !== undefined) await setActivity($, ref, 'in')
    return next(e)
  })

  // A successful `gh pr review` marks the PR posted; it stays listed until the queue drops it.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.isError || ran.deny !== undefined) return ran
    const refs = postedRefs(e.command)
    for (const ref of refs) await setStatus($, ref, 'posted')
    // A posted review has been decided, so its choice buttons go away.
    await clearChoices($, refs)
    return ran
  })

  // The agent offers the next steps for a review it drafted, as buttons on the pull request's row.
  on('tool.call', { tool: `mcp__pr-review-queue__${OFFER_TOOL}` }, async ($, e) => {
    const input = e as unknown as { ref?: unknown; choices?: unknown }
    const ref = typeof input.ref === 'string' ? refsIn(input.ref)[0] : undefined
    const raw = Array.isArray(input.choices) ? (input.choices as { glyph?: unknown; action?: unknown }[]) : []
    const choices: Choice[] = []
    for (const c of raw.slice(0, MAX_CHOICES)) {
      const glyphs = typeof c?.glyph === 'string' ? glyphsOf(c.glyph) : undefined
      const action = typeof c?.action === 'string' ? c.action.trim() : ''
      if (glyphs === undefined || action === '') {
        return { deny: `Each choice needs an action and one or two glyphs from ${Object.keys(PALETTE).join(' ')}; ${JSON.stringify(c?.glyph)} is not one.` }
      }
      choices.push({ glyph: glyphs.join(''), action })
    }
    if (ref === undefined || choices.length === 0) {
      return { deny: 'Pass ref as owner/repo#N and at least one choice.' }
    }
    await update($, choicesAtom, all => ({ ...all, [ref]: choices }))
    // Buttons show only on a waiting row the list draws, so a hidden pull
    // request or one past the row limit gets the words-only answer.
    const q = await read($, queue)
    const hiddenRefs = new Set((await read($, hiddenAtom)).map(entry => entry.ref))
    const isShown =
      !hiddenRefs.has(ref) &&
      (await read($, listsAtom)).reviews &&
      q?.kind === 'ok' &&
      layoutOf(q.items, hiddenRefs, (await read($, hiddenAtEditStart)).reviews).rows.some(item => refOf(item) === ref)
    // A collapsed list draws no rows, so offering buttons opens it.
    if (isShown) await update($, isExpanded, () => true)
    return {
      result: isShown
        ? `The queue shows ${choices.map(c => c.glyph).join(' ')} on ${ref}. End your reply with one sentence naming your recommended button by its glyph.`
        : `The PR review queue is not showing ${ref}, so the buttons are not visible. Ask the person in words which step to take.`,
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const shown = await read($, listsAtom)
    if (e.props.hasSurvey || !isAnyOn(shown)) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)

    // The first check has not finished, so the row says the queue is on and checking.
    const q = await read($, queue)
    const m = await read($, mine)
    if (q === null && m === null) {
      return <Text dimColor>{shown.reviews ? 'Checking for reviews…' : 'Checking your pull requests…'}</Text>
    }

    const status = await read($, statuses)
    const hiddenRefs = new Set((await read($, hiddenAtom)).map(entry => entry.ref))
    const hiddenOnOpen = await read($, hiddenAtEditStart)
    const tick = await read($, frame)
    const doing = await read($, activity)
    const expanded = await read($, isExpanded)
    const mineExpanded = await read($, isMineExpanded)
    const offered = await read($, choicesAtom)
    if (hoverColors === undefined) {
      const settings = await $.config.list().catch(() => [])
      hoverColors = hoverPalette(settings.find(setting => setting.key === 'theme')?.value)
    }
    const palette = hoverColors
    const phase = tick % HOVER_FADE.length
    // A short scope names one hit target, even when its label contains several colored Text runs.
    const hover = (scope: string, tone = 'text') => palette
      ? { scope, inverse: false, dimColor: false, color: (palette[tone] ?? palette.text!)[phase]! }
      : { scope, inverse: false, color: tone, dimColor: HOVER_FADE[phase]! >= 0.14 }
    const columns = e.props.bodyColumns > 0 ? e.props.bodyColumns : 80

    const shownScopes = await read($, scopesAtom)

    /** The scope buttons a list's header shows while the eyes do, with the list's scope marked. */
    const scopeButtons = (prefix: string, list: ListName) =>
      SCOPE_LABELS.flatMap(([scope, label]) => {
        const key = `${prefix}scope-${scope}`
        const isOn = shownScopes[list] === scope
        const tone = isOn ? 'suggestion' : 'inactive'
        const what = list === 'reviews' ? 'reviews' : 'my pull requests'
        const where = scope === 'repo' ? 'this repository' : scope === 'org' ? "this repository's owners" : 'every repository'
        return [
          <Button key={key} label={`Show ${what} from ${where}`} plain hover={hover(key, tone)} onPress={() => setScope($, list, scope)}>
            <Text color={tone} bold={isOn} hover={hover(key, tone)}>{`[${label}]`}</Text>
          </Button>,
          <Text key={`${key}-gap`}> </Text>,
        ]
      })

    /**
     * A list's first line: the control that shows this list's eyes, the scope
     * buttons while its eyes show, then the list's count or state. The review
     * list's parts keep their unprefixed keys.
     */
    const headerOf = (prefix: string, list: ListName, body: RenderChildren, open?: (isOpen: boolean) => Promise<void>) => {
      const editing = hiddenOnOpen[list] !== null
      const editHover = hover(`${prefix}edit`)
      return (
        <Box key={`${prefix}header`} flexDirection="row">
          <Button
            key={`${prefix}edit`}
            label={editing ? 'Hide PR visibility controls' : 'Show PR visibility controls'}
            plain
            hover={editHover}
            onPress={async () => {
              await setEditing($, list, editing ? null : [...hiddenRefs])
              if (!editing && open) await open(true)
            }}
          >
            <Text bold hover={editHover}>{editing ? '' : ''}</Text>
          </Button>
          <Text key={`${prefix}edit-gap`}> </Text>
          {editing ? scopeButtons(prefix, list) : null}
          {body}
        </Box>
      )
    }

    /** The count, which is the toggle, so a click anywhere on it shows or hides the list. */
    const toggleOf = (prefix: string, list: ListName, text: string, isOpen: boolean, open: (isOpen: boolean) => Promise<void>) => {
      const listHover = hover(`${prefix}list`)
      return (
        <Button
          key={`${prefix}toggle`}
          label={isOpen ? 'Hide the list' : 'Show the list'}
          plain
          hover={listHover}
          onPress={async () => {
            // Collapsing a list also leaves editing, since its controls are on the rows.
            if (isOpen) await setEditing($, list, null)
            await open(!isOpen)
          }}
        >
          <Text color="warning" hover={hover(`${prefix}list`, 'warning')}>{`${text} `}</Text>
          <Text hover={listHover}>{isOpen ? '▼' : '▶'}</Text>
        </Button>
      )
    }

    /** The pull requests waiting on my review. */
    const reviewSection = (): RenderChildren[] => {
      if (q === null) return [headerOf('', 'reviews', <Text key="reviews-checking" dimColor>Checking for reviews…</Text>)]
      if (q.kind === 'error') {
        return [headerOf('', 'reviews', <Text key="reviews-error" color="error">The PR review check failed: {q.reason}</Text>)]
      }
      const partial = q.isComplete ? '' : ' (partial)'
      // A queue with no pull requests still draws its count, so the row shows the
      // queue is on. It has no list to show, so it has no toggle.
      if (q.items.length === 0) {
        return [headerOf('', 'reviews', <Text key="reviews-empty" color="warning">{`Reviews waiting: 0${partial}`}</Text>)]
      }
      const { visible, rows, notShown } = layoutOf(q.items, hiddenRefs, hiddenOnOpen.reviews)
      // A posted review stays on its line with a check mark but no longer counts as waiting.
      const posted = visible.filter(item => status[refOf(item)] === 'posted').length
      const hiddenCount = q.items.length - visible.length
      const total = Math.max(0, q.total - hiddenCount - posted)
      const openReviews = async (isOpen: boolean) => {
        await update($, isExpanded, () => isOpen)
      }
      const header = headerOf('', 'reviews', toggleOf('', 'reviews', `Reviews waiting: ${total}${partial}`, expanded, openReviews), openReviews)
      if (!expanded) return [header]

      const editing = hiddenOnOpen.reviews !== null
      /** The title cut to the room a row leaves after its marker, its ref, and `used` more columns. */
      const titleOf = (item: QueueItem, used: number) => {
        // Marker and spaces take 3 columns, the edit control 2 more; one more keeps the row off the last column.
        const room = columns - 4 - (editing ? 2 : 0) - Array.from(refOf(item)).length - used
        return room >= 8 ? fit(item.title, room) : ''
      }

      /** A row's marker, reference, and title. */
      const body = (item: QueueItem, isHidden: boolean, title: string, scope?: string) => {
        const ref = refOf(item)
        const state = status[ref]
        const marker = state === undefined || state === 'starting' ? '○' : state === 'posted' ? '✓' : '●'
        if (isHidden) {
          return <Text key="hidden-pr" color="inactive" strikethrough>{marker} {ref}{title ? ` ${title}` : ''}</Text>
        }
        const [org, repo] = item.repo.split('/')
        const runHover = (tone?: string) => scope === undefined ? undefined : hover(scope, tone)
        const color = markerColor(state, doing[ref], tick)
        // An array, since a Button holds strings and Text only, never a fragment's Box.
        return [
          <Text key="marker" color={color} hover={runHover(color)}>{marker}</Text>,
          <Text key="gap"> </Text>,
          <Text key="org" color="suggestion" hover={runHover('suggestion')}>{org}</Text>,
          <Text key="slash" dimColor hover={runHover('inactive')}>/</Text>,
          <Text key="repo" color="claude" hover={runHover('claude')}>{repo}</Text>,
          <Text key="number" color="warning" hover={runHover('warning')}>#{item.number}</Text>,
          title ? <Text key="title" hover={runHover()}> {title}</Text> : null,
        ]
      }

      return [
        header,
        ...rows.map((item, rowIndex) => {
          const ref = refOf(item)
          const state = status[ref]
          const isHidden = hiddenRefs.has(ref)
          const canStart = !isHidden && (state === undefined || state === 'failed')
          const prScope = `pr-${rowIndex}`
          const eyeHover = hover(`eye-${rowIndex}`)
          const choices = isHidden ? [] : offered[ref] ?? []
          // Each button is followed by the space before the next part.
          const used = choices.reduce((n, c) => n + widthOf(c) + 1, 0)
          const title = titleOf(item, used)
          const contents = body(item, isHidden, choices.length > 0 ? '' : title, canStart ? prScope : undefined)
          return (
            <Box key={`row-${ref}`} flexDirection="row">
              {editing ? (
                <Button
                  key={`visibility-${ref}`}
                  label={`${isHidden ? 'Show' : 'Hide'} ${ref}`}
                  plain
                  hover={eyeHover}
                  onPress={() => setHidden($, 'reviews', ref, !isHidden)}
                >
                  <Text hover={eyeHover}>{isHidden ? EYE_CLOSED : EYE}</Text>
                </Button>
              ) : null}
              {editing ? <Text key="visibility-gap"> </Text> : null}
              {canStart ? (
                <Button
                  key={`pr-${ref}`}
                  plain
                  hover={hover(prScope)}
                  onPress={async () => {
                    await markStarting($, [ref])
                    // The command queues a model turn that outlasts the press budget, so it is not awaited.
                    void $.command.run({ command: config.reviewCommand, args: ref }).catch(err =>
                      $.ui.toast(`Could not start the review of ${ref}: ${err instanceof Error ? err.message.slice(0, 80) : 'unknown error'}`),
                    )
                  }}
                >
                  {contents}
                </Button>
              ) : contents}
              {choices.flatMap((choice, choiceIndex) => {
                const scope = `choice-${rowIndex}-${choiceIndex}`
                const bracketHover = hover(scope, BRACKET_COLOR)
                return [
                  <Text key={`choice-gap-${choice.glyph}`}> </Text>,
                  <Button
                    key={`choice-${choice.glyph}-${ref}`}
                    label={choice.action}
                    plain
                    hover={hover(scope)}
                    onPress={async () => {
                      await clearChoices($, [ref])
                      // The prompt starts a model turn that outlasts the press budget, so it is not awaited.
                      void $.prompt
                        .submit({ text: `${choice.glyph} ${choice.action}`, asUser: true })
                        .catch(err =>
                          $.ui.toast(`Could not send ${choice.glyph} for ${ref}: ${err instanceof Error ? err.message.slice(0, 80) : 'unknown error'}`),
                        )
                    }}
                  >
                    {[
                      <Text key="open" color={BRACKET_COLOR} hover={bracketHover}>[</Text>,
                      ...(glyphsOf(choice.glyph) ?? []).flatMap((glyph, i) => [
                        <Text key={`glyph-${i}`} color={PALETTE[glyph]!.color} hover={hover(scope, PALETTE[glyph]!.color)}>{glyph}</Text>,
                        PALETTE[glyph]!.isWide ? <Text key={`spill-${i}`}> </Text> : null,
                      ]),
                      <Text key="close" color={BRACKET_COLOR} hover={bracketHover}>]</Text>,
                    ]}
                  </Button>,
                ]
              })}
              {choices.length > 0 && title ? <Text key="title"> {title}</Text> : null}
            </Box>
          )
        }),
        notShown > 0 ? <Text key="reviews-more" dimColor>{notShown} more are not shown.</Text> : null,
      ]
    }

    /** My own open pull requests, each with its merge status and a button for open review findings. */
    const mineSection = (): RenderChildren[] => {
      if (m === null) return [headerOf('mine-', 'mine', <Text key="mine-checking" dimColor>Checking your pull requests…</Text>)]
      if (m.kind === 'error') return [headerOf('mine-', 'mine', <Text key="mine-error" color="error">The My PRs check failed: {m.reason}</Text>)]
      const partial = m.isComplete ? '' : ' (partial)'
      if (m.items.length === 0) return [headerOf('mine-', 'mine', <Text key="mine-empty" color="warning">{`My PRs: 0${partial}`}</Text>)]
      // Every row is drawn, and the band scrolls when they outgrow it. While the
      // eyes show, hidden rows keep their places so they can be brought back.
      const visible = m.items.filter(item => !hiddenRefs.has(refOf(item)))
      const editing = hiddenOnOpen.mine !== null
      const rows = editing ? m.items : visible
      const total = Math.max(0, m.total - (m.items.length - visible.length))
      const openMine = async (isOpen: boolean) => {
        await update($, isMineExpanded, () => isOpen)
      }
      const header = headerOf('mine-', 'mine', toggleOf('mine-', 'mine', `My PRs: ${total}${partial}`, mineExpanded, openMine), openMine)
      if (!mineExpanded) return [header]
      return [
        header,
        ...rows.map((item, rowIndex) => {
          const ref = refOf(item)
          const isHidden = hiddenRefs.has(ref)
          const merge = mergeStatusOf(item)
          const state = status[ref]
          const isBusy = state === 'starting' || state === 'running'
          const hasFindings = !isHidden && item.findings > 0
          const findingsText = `${item.findings} finding${item.findings === 1 ? '' : 's'}`
          // The marker, spaces and edit control as a review row counts them, the status word, and the bracketed button.
          const used = 1 + Array.from(merge.label).length + (hasFindings ? 3 + findingsText.length : 0)
          const room = columns - 4 - (editing ? 2 : 0) - Array.from(ref).length - used
          const title = room >= 8 ? fit(item.title, room) : ''
          const eyeHover = hover(`mine-eye-${rowIndex}`)
          const scope = `findings-${rowIndex}`
          const findingsColor = state === undefined ? 'warning' : markerColor(state, doing[ref], tick)
          const [org, repo] = item.repo.split('/')
          return (
            <Box key={`mine-row-${ref}`} flexDirection="row">
              {editing ? (
                <Button
                  key={`visibility-${ref}`}
                  label={`${isHidden ? 'Show' : 'Hide'} ${ref}`}
                  plain
                  hover={eyeHover}
                  onPress={() => setHidden($, 'mine', ref, !isHidden)}
                >
                  <Text hover={eyeHover}>{isHidden ? EYE_CLOSED : EYE}</Text>
                </Button>
              ) : null}
              {editing ? <Text key="visibility-gap"> </Text> : null}
              {isHidden ? (
                <Text key="hidden-pr" color="inactive" strikethrough>{`● ${ref} ${merge.label}${title ? ` ${title}` : ''}`}</Text>
              ) : (
                [
                  <Text key="marker" color={merge.tone}>●</Text>,
                  <Text key="gap"> </Text>,
                  <Text key="org" color="suggestion">{org}</Text>,
                  <Text key="slash" dimColor>/</Text>,
                  <Text key="repo" color="claude">{repo}</Text>,
                  <Text key="number" color="warning">#{item.number}</Text>,
                  <Text key="merge" color={merge.tone}>{` ${merge.label}`}</Text>,
                ]
              )}
              {hasFindings ? <Text key="findings-gap"> </Text> : null}
              {hasFindings && isBusy ? <Text key="findings-busy" color={findingsColor}>{`[${findingsText}]`}</Text> : null}
              {hasFindings && !isBusy ? (
                <Button
                  key={`findings-${ref}`}
                  label={`Address the review findings on ${ref}`}
                  plain
                  hover={hover(scope)}
                  onPress={async () => {
                    await markStarting($, [ref])
                    // The command queues a model turn that outlasts the press budget, so it is not awaited.
                    void $.command.run({ command: config.addressCommand, args: ref }).catch(async err => {
                      // A command that never started leaves the row red with its button, so it can be pressed again.
                      await setStatus($, ref, 'failed')
                      await $.ui.toast(`Could not start on the findings of ${ref}: ${err instanceof Error ? err.message.slice(0, 80) : 'unknown error'}`)
                    })
                  }}
                >
                  {[
                    <Text key="open" color={BRACKET_COLOR} hover={hover(scope, BRACKET_COLOR)}>[</Text>,
                    <Text key="label" color={findingsColor} hover={hover(scope, findingsColor)}>{findingsText}</Text>,
                    <Text key="close" color={BRACKET_COLOR} hover={hover(scope, BRACKET_COLOR)}>]</Text>,
                  ]}
                </Button>
              ) : null}
              {title && !isHidden ? <Text key="title"> {title}</Text> : null}
            </Box>
          )
        }),
      ]
    }

    return <Box flexDirection="column">{[...(shown.reviews ? reviewSection() : []), ...(shown.mine ? mineSection() : [])]}</Box>
  })
}
