export type QueueItem = {
  repo: string
  number: number
  title: string
  kind: 'new' | 're_review' | 'unknown'
}

export type Queue =
  | { kind: 'ok'; total: number; isNew: number; reReview: number; isComplete: boolean; items: QueueItem[] }
  | { kind: 'error'; reason: string }

/**
 * starting: the review command ran and no subagent has taken it yet; running: a
 * subagent is reviewing; done: the review finished and waits to be posted;
 * failed: the review ended in an error or a refusal; posted: the review was
 * posted, and the line stays until the queue drops it.
 */
export type ReviewStatus = 'starting' | 'running' | 'done' | 'failed' | 'posted'

/** What a running reviewer is doing: in, reading input or waiting on a tool; out, writing. */
export type Activity = 'in' | 'out'

/**
 * A next step the agent offers on a pull request: the one or two palette glyphs
 * its button shows, and the instruction a press sends the agent.
 */
export type Choice = { glyph: string; action: string }

/** One of my open pull requests, with what GitHub reports about merging it and the review findings still open on it. */
export type MineItem = {
  repo: string
  number: number
  title: string
  isDraft: boolean
  /** GitHub's mergeable value: MERGEABLE, CONFLICTING or UNKNOWN. */
  mergeable: string
  /** GitHub's mergeStateStatus, such as CLEAN, BLOCKED, BEHIND or DIRTY. */
  mergeState: string
  /** GitHub's reviewDecision, or an empty string when the repository has no review rules. */
  reviewDecision: string
  /** The head commit's combined check state, such as SUCCESS, FAILURE or PENDING, or an empty string when it has no checks. */
  checks: string
  /** How many review findings are open. */
  findings: number
  /** A hash of the open findings' ids, which changes when a finding arrives or goes. */
  findingsKey: string
}

export type Mine =
  | { kind: 'ok'; total: number; isComplete: boolean; items: MineItem[] }
  | { kind: 'error'; reason: string }

/** Which repositories a list searches: the workspace's repository, its owners, or every repository. */
export type Scope = 'repo' | 'org' | 'all'

/** Each list's scope. */
export type Scopes = { reviews: Scope; mine: Scope }

/** Which lists are on. */
export type Lists = { reviews: boolean; mine: boolean }

/** A hidden pull request, and the query of the list it was hidden in (the name of its shared file). */
export type HiddenEntry = { ref: string; query: string }

declare module 'claude-code' {
  interface PluginState {
    'pr-review-queue': {
      /** Which lists this session checks and draws. */
      lists: Shaped<Lists>
      /** Each list's pull requests in its last good result, whose statuses are kept while it is off. */
      seen: Shaped<Record<keyof Lists, string[]>>
      /** Each of my pull requests' findingsKey in the last good My PRs result, by PR. */
      findingKeys: Shaped<Record<string, string>>
      isExpanded: boolean
      queue: Shaped<Queue | null>
      /** My open pull requests, or null until the first check finishes. */
      mine: Shaped<Mine | null>
      /** Whether the My PRs list is shown. */
      isMineExpanded: boolean
      /** Each list's scope, which the scopes file keeps for each directory. */
      scopes: Shaped<Scopes>
      statuses: Shaped<Record<string, ReviewStatus>>
      agents: Shaped<Record<string, string>>
      /** What each running review's subagent is doing, by PR. */
      activity: Shaped<Record<string, Activity>>
      /** The main turn that runs each starting PR's review command, by PR. */
      commandTurns: Shaped<Record<string, string>>
      /** Animation frame for clickable text on hover and running review markers. */
      frame: number
      /** Pull requests hidden with their visibility controls, also kept in the shared store. */
      hidden: Shaped<HiddenEntry[]>
      /** Hidden refs each list gave a slot when its controls opened, or null while they are closed. */
      hiddenAtEditStart: Shaped<Record<keyof Lists, string[] | null>>
      /** The choice buttons the agent offered on each pull request, by PR. */
      choices: Shaped<Record<string, Choice[]>>
    }
  }
}
