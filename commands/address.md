---
description: Address the review findings on one of my pull requests from the My PRs list
argument-hint: owner/repo#N
---
Address the open review findings on my pull request $ARGUMENTS.

1. Collect the findings with the aid-pr skill, or run `AID.pr --repo <owner/repo> --pr <N> --json` if that skill is not installed. A finding is an unresolved review thread that is not outdated, a review that requests changes, or a review submitted after the head commit whose text asks me to change, fix, check or answer something. An approving review counts when its text does that. My own comments are not findings.
2. Check out the pull request's head commit in a new git worktree of my local clone of the repository, after fetching, so the worktree has the latest head. If I have no local clone, clone the repository into a new directory. Make every change in that checkout.
3. Read each finding and the code it points at, and decide whether the finding is valid.
4. When a finding is valid and its fix is obvious and you are highly confident in it, make the fix, run the repository's tests or linters that cover it, commit it, and push it to the pull request's head branch.
5. When you are not highly confident, or the finding needs a decision from me, leave the code unchanged. Explain in plain, non-technical language what the reviewer found, whether you think it is valid, and what change they suggested, if any. When there are distinct ways to fix it, ask me to choose with the AskUserQuestion tool, with your recommendation first. Otherwise, ask me what I want to do and talk it through with me.
6. End with one line per finding that says whether you fixed and pushed it, are waiting on my answer, or found it invalid.
