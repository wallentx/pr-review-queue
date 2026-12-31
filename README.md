# pr-review-queue

pr-review-queue is a Claude Code mod that lists the GitHub pull requests waiting on your review, and the open ones you created, above the prompt. Picking a pull request from the list starts a review of it, and each row shows whether its review is queued, running, finished, or posted.

## Requirements

1. The mod reads the queue with `AID.review-queue` from [AIDecisions-Toolkit](https://github.com/wallentx/AIDecisions-Toolkit), so you need access to that repository and the toolkit installed. Its `./install.sh` builds the suite into `~/.local/bin`. The mod finds `AID.review-queue` on Claude Code's PATH, and the `aidPath` option takes an absolute path when it is somewhere else.
2. `AID.review-queue` calls GitHub through the `gh` CLI, so `gh auth status` must show you signed in.
3. Picking a pull request runs a slash command with `owner/repo#N` as its argument. The plugin ships `/pr-review-queue:review` for this, so the queue works without extra setup. The `reviewCommand` option names a different command when you want your own.

## Install

At the prompt of a Claude Code terminal session, run:

```
/plugin install pr-review-queue --marketplace wallentx/pr-review-queue
```

Claude Code asks `Add marketplace?`, which you answer with `y`. You then choose a scope, and the user scope comes first. A screen for the options below follows, and the mod is active in that session once the install finishes.

From a shell, run:

```sh
claude plugin install pr-review-queue --marketplace wallentx/pr-review-queue
```

In the desktop app, click + next to the prompt box, then Plugins, then Add marketplace with `wallentx/pr-review-queue`, then Add plugin.

## Use

The queue starts off in every session. Run `/pr-queue on` to turn it on and `/pr-queue off` to turn it off, and `/pr-queue` with no argument toggles it. The switch applies to the session you run it in, so other open sessions and new ones keep their own setting. While the queue is off, the session runs no checks.

The queue has two lists, and each has its own switch. `Reviews waiting` holds the pull requests waiting on your review, and `My PRs` holds the open pull requests you created, without drafts.

| Command | Effect |
| --- | --- |
| `/pr-review-queue:reviews on` or `off` | Switches `Reviews waiting` and leaves `My PRs` as it is. |
| `/pr-review-queue:mine on` or `off` | Switches `My PRs` and leaves `Reviews waiting` as it is. |
| `/pr-review-queue:reviews` or `/pr-review-queue:mine` | Toggles that list. |
| `/pr-review-queue:unhide` | Shows every hidden pull request again, or only the `owner/repo#N` you add. |
| `/pr-queue on` or `off` | Switches both lists. |
| `/pr-queue` | Turns both lists off when either is on, and both on otherwise. |

The shorter `/pr-queue reviews`, `/pr-queue mine` and `/pr-queue unhide` do the same, but the command menu does not list them.

A list that is off is neither checked nor drawn. Its review markers come back when you turn it on again.

Each list is updated by one shared updater per query, however many sessions show it. A session works out the exact search it would send to GitHub, from its scope and the owners `AID.review-queue --dry-run` reports, and attaches to the shared result of that search. Its directory does not matter, so sessions in different repositories of one owner share an updater, and so do sessions that have different lists on. Sessions whose searches differ, such as for different owners, each have their own. A Repo review scope searches its whole owner and shows its part of the result, so it shares the owner's updater. When `AID.review-queue` does not report its search, only sessions in the same directory share.

The sharing also covers `aidPath` for the review list, and `GH_TOKEN`, `GITHUB_TOKEN`, `GH_HOST` and `GH_CONFIG_DIR`, which choose the GitHub account and host, so sessions signed in differently keep separate results. Those values reach the cache only as part of a hash in the file name. The shared results are files under `${XDG_CACHE_HOME:-~/.cache}/pr-review-queue/`, named `reviews-*.json` and `mine-*.json`.

The updater runs inside one of the open sessions, and no process stays behind when they all close. Each session reads the files every 30 seconds. When a result is older than the `refreshMinutes` option (2 minutes by default), one session claims the next check, runs it, and writes the new result, and the others pick it up on their next read. Any session can claim the check after that, so closing one does not stop the updates. A session that turns a list on while a recent result exists shows that result at once. A claim lapses after 150 seconds, so a session that exits mid-check does not stall the others for longer. A shared file that still fails to parse after a minute was left truncated, and the next session to check writes over it. When the cache directory cannot be written, or neither `XDG_CACHE_HOME` nor `HOME` is set, the session shows a toast and runs its own checks at that interval.

When pull requests are waiting, a row reads ` Reviews waiting: N` followed by a triangle. The triangle points right while the list is hidden and down while it is shown. Click anywhere on the text or the triangle, or press ctrl+x then Tab to focus it and press Enter, to show or hide the list. Each line shows one pull request as `owner/repo#N` in fixed colors, followed by its title cut to fit the width. Pick a waiting pull request marked with a gray `○` to start its review.

Hover over a clickable control to see its text brighten and dim on a two-second cycle. Each eye, review action, and header button highlights individually.

Click the bold **** to show a regular-weight Octicons eye beside each pull request. Click `` to mark a row hidden. Its eye changes to `` and its text turns gray with a strikethrough. Click `` to restore the row in place. Click **** to close the controls and hide the marked rows. Reopening **** shows their eyes again. The waiting count excludes hidden rows, and other open sessions pick up visibility changes within 30 seconds.

Each list has its own sidebar button. Clicking it opens that list and shows the eyes and the `[Repo] [Org] [All]` scope buttons for that list only, and the other list stays as it is. Collapsing a list closes its controls.

The list keeps its queue order. When you open the controls, the list reserves space for previously hidden pull requests within its nine-row limit so you can restore them. A hidden pull request that stops waiting for your review, because you posted one or it was merged or closed, is forgotten after the next complete check of the query that hid it. Sessions with a different owner, workspace, or GitHub account run a different query, so their checks leave it hidden. `/pr-review-queue:unhide owner/repo#N` restores one pull request from the prompt, and `/pr-review-queue:unhide` restores them all.

| Marker | Meaning |
| --- | --- |
| gray `○` | The pull request waits for review. Picking it starts one. |
| yellow `○` | The review command ran, and no subagent has taken the review yet. |
| pulsing `●` | A subagent is reviewing it. The dot cycles between yellow and blue while the model reads its input or a tool runs, and between yellow and red while the model writes. |
| green `●` | The review finished, and its draft waits for you. |
| red `●` | The review ended in an error or a refusal. Picking it starts another. |
| blue `✓` | The review was posted. The line stays until a complete check no longer lists the pull request, and it no longer counts as waiting. |

A failed check shows a red line with the reason, so a failure never reads as an empty queue.

## Choice buttons

After the agent drafts a review, it calls the `offer_choices` tool, which the mod registers, to put buttons after `owner/repo#N`, such as `[✓] [✓🗩 ] [⊘]`. The brackets are light blue. Each button shows one or two glyphs from a fixed palette of GitHub review actions, and the agent writes what each button does for that review. Two glyphs combine actions, so `✓🗩` approves with comments. Clicking a button sends its action to the agent as your own message, starting with its glyph, and removes the buttons. Posting a review also removes them. You can still type an answer instead. Offering buttons opens a collapsed list. When the pull request is hidden or falls past the 9 lines the list draws, the tool tells the agent that the buttons are not visible, and the agent asks you in words.

| Glyph | Usual meaning |
| --- | --- |
| green `✓` | Approve. |
| `🗩` | Comment. |
| `🗈` | Post suggested changes. |
| red `⊘` | Request changes. |

The meanings guide the agent and are not enforced. The mod refuses a glyph outside the palette, or more than two glyphs on one button. Most fonts draw `🗩` and `🗈` two cells wide, so each is followed by a space for it to spill into.

## Review command

`/pr-review-queue:review owner/repo#N` collects the pull request's evidence with `AID.pr`, starts one subagent to review the diff, and shows you a draft review with choice buttons on its line. It posts nothing until you pick a button or answer in words. It then submits the review with `gh pr review`, or with a `gh api` POST when the review has inline comments. You can also type the command yourself for a pull request that is not in the queue.

To use your own command, set `reviewCommand` to its name without the slash. The status markers below depend on what that command does, so a replacement needs to start a subagent with `owner/repo#N` in its prompt and post with `gh pr review` or a `gh api` POST to the pull request's reviews for the line to pulse, turn green, and then show a check.

## Status tracking

A line turns yellow when the review command runs with `owner/repo#N` in its arguments, whether you picked the line or typed the command. The main turn whose prompt names `owner/repo#N` is that review's own turn. When a subagent whose prompt contains `owner/repo#N` starts, the line becomes that subagent's, and its dot pulses until the subagent's turn ends.

How the turn ends sets the dot. An answer turns it green, an error or a refusal turns it red, and ctrl+c turns it gray again so the line can be picked again. When the review's own main turn ends before any subagent started, the same rule applies, so a review the model did in the main conversation turns green. Each queue check and every 2 seconds of pulsing also compare the tracked subagents with the engine's agent list, so a subagent that was killed or vanished without an event still turns its dot gray.

A line turns into a blue check when a Bash call that posts a review succeeds: `gh pr review N --repo owner/repo` with `--approve`, `--request-changes`, or `--comment`, or a `gh api` POST to `repos/owner/repo/pulls/N/reviews`. The line stays listed until a later complete check no longer lists the pull request.

## Options

You set these on the install screen or later in `/config`.

| Option | Default | Effect |
| --- | --- | --- |
| `aidPath` | `AID.review-queue` | The executable, by name on PATH or as an absolute path. |
| `owner` | empty | The GitHub organization or user to list. Empty lets `AID.review-queue` infer it from its config or the workspace's git remotes. |
| `workspace` | empty | An absolute directory to infer the owner from. Empty uses the session's working directory. |
| `refreshMinutes` | `2` | How often, from 1 to 60 minutes, the queue runs `AID.review-queue` for a new result. Sessions that share a result fetch at most this often between them. |
| `reviewCommand` | `pr-review-queue:review` | The slash command, without its slash, that picking a pull request runs. |

## Scopes

A list's scope is `repo` for the workspace's repository, `org` for its owners, or `all` for every repository. In a folder of repositories, such as `~/src`, `org` covers the owners `AID.review-queue` finds in them, and `repo` shows an error because the folder is not a repository itself.

Each directory keeps its own scopes, and one file outside your repositories holds them all: `${XDG_CONFIG_HOME:-~/.config}/pr-review-queue/config.json`. Picking a scope with the `[Repo] [Org] [All]` buttons writes that list's scope for the session's directory, and creates the file the first time. You can also edit the file:

```json
{
  "default": { "reviews": "org", "mine": "org" },
  "directories": {
    "~/src": { "reviews": "org", "mine": "all" },
    "~/src/my-project": { "mine": "repo" }
  }
}
```

A directory is the one the session started in, as an absolute path or with `~`, and it does not cover the directories inside it. A list the directory leaves out uses `default`, and then `org`. Every key is optional. A session with a list on picks up an edit within 30 seconds. When the file does not parse, a toast says so, the session keeps its scopes, and the buttons change the scope for that session without writing over the file.

## Releases

Each merge to `main` runs the Release workflow. The workflow reads the conventional commit types since the last `vX.Y.Z` tag and raises the version in `.claude-plugin/plugin.json`. A breaking change, written as `type!:` or with a `BREAKING CHANGE:` footer, raises the major version. A `feat` commit raises the minor version, and any other change raises the patch version. A merge commit counts through the pull request title it records. Tags that are not `vX.Y.Z`, or that are outside `main`'s history, do not count as releases. The workflow then commits `chore(release): vX.Y.Z` to `main`, tags it, and publishes a GitHub release with generated notes. `claude plugin update pr-review-queue@pr-review-queue` installs a new version only when this number changes, so pull requests leave the version alone. A version raised by hand in a merged pull request is used when it is higher than the computed one. When the version commit and tag were pushed but the GitHub release failed, rerunning the workflow publishes that release without another bump. Running the workflow from the Actions tab with a `bump` of `patch`, `minor`, or `major` overrides the commit types.

## Development

```sh
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

`claude --plugin-dir .` starts a session with the mod loaded from this folder and reloads it when a file changes. The engine writes type definitions to `.claude-plugin/types/` when it loads the mod, and `tsc -p .` type-checks the mod after that.
