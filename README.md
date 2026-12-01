![RevEngine](.github/banner.png)

[![ReviewBench: #1 at 59.6% F1, Oct 16 2026](https://img.shields.io/badge/ReviewBench-%231%20at%2059.6%25%20F1%2C%20Oct%2016%202026-129f6b?style=flat-square&labelColor=555555)](https://review-bench.ai)

**RevEngine** is a code reviewer you can run as a GitHub Action in your own repo.

[Install](docs/INSTALL.md) | [Example review](https://github.com/laude-institute/headlong/pull/155#pullrequestreview-5529766020) | [Another example](https://github.com/laude-institute/headlong/pull/150#pullrequestreview-5529787934) | [Benchmark results](docs/REVIEWBENCH.md#results) | [Announcement on X](https://x.com/LaudeInstitute/status/2111263666763116982)

> [!IMPORTANT]
> RevEngine is early work. Expect frequent changes. Each review costs money in model tokens, so use a model API key with a spending limit.

## Use it

1. Set up the Action with [docs/INSTALL.md](docs/INSTALL.md).
2. Comment `/review` on a pull request.
3. The findings come back as one review, with comments on the changed lines and a short summary that opens with merge advice.

Comment `/review agent` instead for a review meant for an agent that manages the pull request: a fast swarm of cheap model reviews, with every finding listed in one comment. See [Agent reviews](docs/INSTALL.md#agent-reviews). Comment `/review recheck` for a recheck of only the commits pushed since the latest full review, which can clear a pull request after the fix for what that review found. See [Rechecks](docs/INSTALL.md#rechecks).

With Claude Opus 5.5, a typical review takes about 3 minutes and costs about $1 in model tokens.

## How it reviews

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/revengine-diagram-dark.png">
  <img src=".github/revengine-diagram.png" alt="Inputs flow through three steps, Review, Verify and Rank, and come out as a review on the pull request">
</picture>

1. **Review.** A strong model reads the change with read-only tools. It is asked to understand the system before judging the change.
2. **Verify.** A second pass checks every proposed finding against the code, rejects the ones that do not hold, and marks repeats.
3. **Rank.** Duplicates are merged, and the remaining findings are ranked by severity and confidence.

## Safety

- The model only reads the pull request's code. It never runs the code, and the pull request's text is treated as untrusted input.
- The project's rules, such as `AGENTS.md` and `CONTRIBUTING.md`, are read from the base branch, so a pull request cannot rewrite the rules it is reviewed against.
- Only people with write access can start a review, and pull requests from forks are skipped unless you allow them. When a workflow starts reviews on `pull_request` events, a branch in the repository already shows write access, so those reviews run for whoever triggered them, including GitHub Apps. The GitHub App bots named in `allowed-bots`, by default `claude[bot]`, may also start a review with a comment or a manual run.

## Docs

| Doc | What it covers |
|---|---|
| [Install](docs/INSTALL.md) | The workflow to add, and the Action's inputs. |
| [Settings](docs/SETTINGS.md) | Every setting the reviewer container reads. |
| [ReviewBench](docs/REVIEWBENCH.md) | How the reviewer runs in [ReviewBench](https://github.com/review-bench/ReviewBench), an open benchmark for AI code review, and how to run it locally. |
| [Evals](evals/README.md) | Our own checks of severity, merge advice and known false positives on pull requests a person has labeled. |
| [Local](docs/LOCAL.md) | Running the reviewer on your own checkout, without Docker or the benchmark. |

## License

Apache 2.0. See [LICENSE](LICENSE).
