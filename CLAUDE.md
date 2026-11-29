# staqan-yt-cli Development Guide

## ⚠️ CRITICAL RULES

### 🚨 NEVER COMMIT DIRECTLY TO MAIN BRANCH 🚨

**Exception: version bumps (`bun pm version patch/minor`) are committed directly on main.**

**EVERY other commit MUST be on a feature branch:**

```bash
# BEFORE making any changes, create a feature branch
git checkout -b feature/your-feature-name

# Make your changes and commit on the feature branch
git add -A
git commit -m "Description"

# Push feature branch and create PR
git push -u origin feature/your-feature-name
gh pr create --title "Feature: Your Feature" --body "Description"
```

**If you accidentally commit to main:**

```bash
# Undo the commit (keep changes)
git reset --soft HEAD~1

# Create proper feature branch
git checkout -b feature/your-feature-name
git add -A
git commit -m "Description"
git push -u origin feature/your-feature-name
gh pr create
```

**Why this matters:**
- Prevents breaking main branch
- Allows code review via PRs
- Maintains clean git history
- Team workflow best practice

### Verify Branch Before Committing

```bash
# This MUST NOT be "main" — except for version bumps
git branch --show-current

# If it shows "main" and you're NOT doing a version bump, STOP and create feature branch:
git checkout -b feature/your-feature-name
```

---

## Quick Reference

### Install (Homebrew — production + development)

```bash
# First time
brew tap prog893/tap
brew install staqan-yt

# After a release
brew upgrade staqan-yt

# Verify
staqan-yt help
```

> **Never use `npm link` (or `bun link`) for this CLI.** It shadows the
> Homebrew binary with a symlink to the local working tree, so other scripts
> (and your shell) silently start running an unpublished, potentially unstable
> build. If you need to exercise a local change, run the compiled output
> directly from the repo: `bun run build && bun dist/bin/staqan-yt.js <args>`.
> See `docs/development/testing-guide.md`.

### Common Commands

```bash
# Authentication
staqan-yt auth

# Configuration
staqan-yt config list
staqan-yt config set default.channel @staqan
staqan-yt config set default.output csv

# Video operations
staqan-yt get-video --video-id dQw4w9WgXcQ
staqan-yt get-videos --video-ids ID1 ID2
staqan-yt list-videos --channel @channel --limit 5

# All output formats
staqan-yt get-video ID --output json|table|text|csv|pretty
```

### File Locations

**Credentials**: `~/.staqan-yt-cli/`
- `credentials.json` - OAuth 2.0 client credentials
- `token.json` - User access/refresh tokens
- `config.json` - User configuration

**Project Structure**:
```
staqan-yt-cli/
├── bin/staqan-yt.ts          # Main CLI entry point
├── lib/                      # Core utilities
├── commands/                 # All command implementations
├── types/index.ts            # Shared TypeScript types
└── docs/                     # Documentation
```

### Key Patterns

```typescript
// Load output format
const outputFormat = await getOutputFormat(options.output);

// Get authenticated client
const auth = await getAuthenticatedClient();
const youtube = google.youtube({ version: 'v3', auth });

// Load config value
const channel = await getConfigValue('default.channel');

// Spinner pattern
const spinner = ora('Processing...').start();
spinner.succeed('Done!');

// Error pattern
error((err as Error).message);
process.exit(1);
```

---

## Project Overview

A command-line interface for managing YouTube videos and metadata using the YouTube Data API v3. Built with Node.js and designed for programmatic YouTube channel management.

**For detailed documentation**, see:
- User guide: [README.md](README.md)
- Command reference: [docs/](docs/README.md)
- Development guides: [docs/development/](docs/development/README.md)

---

## Documentation Structure

```
staqan-yt-cli/
├── README.md                 # User-facing
├── CONTRIBUTING.md           # Contributor guide
├── CLAUDE.md                 # This file - AI development instructions
└── docs/
    ├── development/          # Development guides (13 guides)
    ├── commands/             # Command reference
    └── *.md                  # Setup, troubleshooting, etc.
```

**When adding commands**: Update `docs/commands/<category>.md` + `lib/customHelp.ts`

**→ See [docs/development/README.md](docs/development/README.md) for guide listings**

---

## 🤖 Subagent Development Workflow

**⚠️ CRITICAL: When a subagent is spawned to work on this tool:**

1. **Read this CLAUDE.md first** - Understand architecture and conventions
2. **Create a feature branch IMMEDIATELY** - BEFORE making any changes:
   ```bash
   git checkout -b feature/your-feature-name
   ```
3. **Make changes** following AWS naming conventions and best practices
4. **Test changes** manually with example commands
5. **Commit on feature branch**:
   ```bash
   git add -A
   git commit -m "Description

   🤖 Generated with [Claude Code](https://claude.com/claude-code)

   Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>"
   ```
6. **Push feature branch and create PR**:
   ```bash
   git push -u origin feature/your-feature-name
   gh pr create --title "Feature: Your Feature" --body "Description"
   ```
7. **Return to parent** after PR is created (do NOT wait for merge)

**Do NOT:**
- ❌ Make changes on main branch
- ❌ Commit directly to main
- ❌ Push to main without a PR
- ❌ Return with uncommitted changes

---

## Architecture Principles

### 1. Clean Separation of Concerns

**This CLI is PURELY programmatic** - it handles YouTube API operations only:
- Fetch video metadata
- List channel videos
- Search videos
- Update video metadata
- OAuth 2.0 authentication

**Semantic/analytical tasks belong elsewhere** (e.g., in project-specific CLAUDE.md files):
- Subtitle analysis
- Content strategy
- Metadata generation logic
- Language-specific tone guidance

**→ See [Architecture Guide](docs/development/architecture.md#clean-separation-of-concerns)**

### 2. Lock Strategy

The CLI uses file-based locks with PID checking to prevent concurrent writes:
- Lock files: `data/{channelId}/completion_cache.json.lock`, `data/handle-to-channel-id.json.lock`
- Locks contain PID + timestamp
- Automatic stale lock detection (PID doesn't exist OR age > 30min)
- Always use try/finally to ensure cleanup

**→ See [Architecture Guide](docs/development/architecture.md#lock-strategy)**

### 3. AWS API Naming Conventions

**🚨 RULE: Everything is a named flag. No positional arguments at all.**

**Exception:** `config` and `cache` are the two command families with positional actions (e.g. `config set <key> <value>`, `config cache rebuild`, `cache clean`). This rule governs resource/API commands; do not apply it to those families.

**Singular = Single-item operations:**
```bash
get-video --video-id <id>        # Get ONE video
update-video --video-id <id>     # Update ONE video
```

**Plural = Batch/list operations:**
```bash
get-videos --video-ids <id1> <id2>     # Get MULTIPLE videos (batch)
list-videos --channel <handle>         # List videos in channel
```

**→ See [Architecture Guide](docs/development/architecture.md#aws-api-naming-conventions)**

### 4. Credential Management

**All credentials stored in**: `~/.staqan-yt-cli/`

**Files:**
- `credentials.json` - OAuth 2.0 client credentials
- `token.json` - User access/refresh tokens (auto-generated)

**Never store credentials:**
- In the repo
- In project directories
- In environment variables

### 5. Configuration Management

**Configuration file location**: `~/.staqan-yt-cli/config.json`

**Available options:**
- `default.channel` - Default channel handle/ID for list-videos and search-videos
- `default.output` - Default output format: `json`, `table`, `text`, `pretty`, or `csv`

**CLI flags always override config defaults.**

---

## Code Structure

```
staqan-yt-cli/
├── bin/staqan-yt.ts          # Main CLI entry point
├── lib/                      # Core utilities (auth, youtube, config, etc.)
├── commands/                 # All command implementations (31 total)
├── types/index.ts            # Shared TypeScript types
├── dist/                     # Compiled output (gitignored)
└── package.json
```

**→ See [Architecture Guide](docs/development/architecture.md#code-structure) for details**

---

## Development Guides

**For detailed implementation guides, see:**

### Core Development
- **[TypeScript Guide](docs/development/typescript-guide.md)** - TypeScript configuration, type safety, ESLint, and common patterns
- **[Adding Commands Guide](docs/development/adding-commands.md)** - Step-by-step command creation with templates
- **[Testing Guide](docs/development/testing-guide.md)** - Manual testing strategies and local development
- **[Error Handling Guide](docs/development/error-handling.md)** - User-friendly error patterns

### Implementation Details
- **[Output Formats Guide](docs/development/output-formats.md)** - Implementing JSON, table, CSV, and pretty output
- **[YouTube API Guide](docs/development/youtube-api-guide.md)** - YouTube Data API v3 patterns and quotas
- **[Security Guide](docs/development/security-guide.md)** - OAuth security and input validation
- **[Architecture Guide](docs/development/architecture.md)** - Lock strategy, hidden commands, scope boundaries
- **[Shell Completion Guide](docs/development/shell-completion-guide.md)** - Bash/zsh completion patterns, variadic flags, and adding new completions

### Maintenance & Operations
- **[Git Workflow Guide](docs/development/git-workflow.md)** - Branch strategy, commits, releases, and protection
- **[E2E Proof and the Merge Gate](docs/development/e2e-and-merge-gate.md)** - Merge gate, E2E proof, and safe live testing
- **[Maintenance Guide](docs/development/maintenance-guide.md)** - Dependency updates and Dependabot vulnerability management
- **[Troubleshooting Guide](docs/development/troubleshooting.md)** - TypeScript and build error resolution

### Quick Start Paths

- **I want to add a new command**: [Adding Commands Guide](docs/development/adding-commands.md)
- **I'm new to the project**: [Architecture Guide](docs/development/architecture.md)
- **I found a security vulnerability**: [Security Guide](docs/development/security-guide.md) + [Maintenance Guide](docs/development/maintenance-guide.md)
- **I need to update dependencies**: [Maintenance Guide](docs/development/maintenance-guide.md)

---

## Adding New Commands (Quick Checklist)

1. **Choose AWS-style name**: `get-video` (singular) or `get-videos` (plural)
2. **Create command file**: `commands/your-command.ts` with proper types
3. **Register in bin/staqan-yt.ts**: Add command with description
4. **Add types** (if needed): Update `types/index.ts`
5. **Build and test**: `bun run type-check && bun run lint && bun run build`
6. **Update documentation**:
   - Add to `docs/commands/<category>.md`
   - Update `lib/customHelp.ts` help grouping
   - Test examples

**→ See [Adding Commands Guide](docs/development/adding-commands.md) for detailed steps and templates.**

---

## Pre-Commit Checklist

**MANDATORY checks before committing:**

- [ ] **On a feature branch?** (NOT main!)
- [ ] **Tested all affected commands?**
- [ ] **Updated documentation?**
  - [ ] README.md (if user-facing changes)
  - [ ] docs/commands/<category>.md (command reference)
  - [ ] lib/customHelp.ts (help grouping)
- [ ] **Following AWS naming conventions?**
- [ ] **Credentials never committed?**

**Verify branch**: `git branch --show-current` (MUST NOT be "main")
**Verify staged files**: `git diff --staged --name-only`

---

## 🚦 Merge Gate + E2E Proof

**CodeRabbit is the merge gate.** A PR merges when CodeRabbit has posted an
`APPROVED` review and CI is green. No separate human sign-off is required.

- **Never merge on `CHANGES_REQUESTED`.** Green checks are not approval:

  ```bash
  gh pr view <N> --repo prog893/staqan-yt-cli --json reviewDecision,reviews \
    --jq '{decision:.reviewDecision, reviews:[.reviews[]|.state]}'
  ```

- **Argue with it when it is wrong**, using measurements or the codebase
  convention. It verifies and withdraws findings that do not hold up.
- **A `COMMENTED` follow-up does not clear a `CHANGES_REQUESTED`.** Bare
  re-kicks usually no-op; ask for an explicit verdict listing each finding.
- **Prefer the least forceful kick, and usually none at all.** Pushing commits
  triggers an incremental review automatically, so do not follow a push with a
  command. Once `available_at` has passed (see the next bullet), a single
  `@coderabbitai resume` is sufficient to get attention back on a PR whose
  previous attempt was rate limited. Reserve `@coderabbitai full review` for
  being completely stuck, after `resume` produced nothing: it re-reads the whole
  diff and spends a quota slot doing what a push or `resume` does for free.
  This chooses **which** command to send once the window is open; it never
  licenses sending one sooner.
- **Total silence means quota**, not a stuck review.
- **Never kick a rate-limited PR on a guess.** Compute
  `available_at = <rate-limit comment>.updated_at + N minutes` (the value is
  relative to `updated_at`, not `created_at`, and does not tick down). Wait,
  then kick **once**. Do not poll a PR that is rate limited.

**Every fix needs an E2E proof, not just unit tests:**

1. Capture the broken behavior on `main` **before** merging.
2. Re-run the **identical** commands **after** merging.
3. Prove no regressions: inputs that worked still work, invalid inputs are
   still rejected, full suite green.

Use exit codes, byte counts and checksums, not eyeballing. Trial-merge locally
when two PRs touch the same files, since CI never tested that combination.

**🚨 Never test mutating commands against published videos.** Use an unlisted
video, capture the full prior state, restore it, and `diff` to prove the
restore was exact.

**→ See [E2E Proof and the Merge Gate](docs/development/e2e-and-merge-gate.md)**

---

## Commit Message Format

```
Brief description of change

Detailed explanation if needed

🤖 Generated with [Claude Code](https://claude.com/claude-code)

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>
```

---

## Release Process

**Single source of truth**: `package.json` is the source of truth for versioning.

### Quick Release (After Completing Work)

Version bumps are done **directly on main** (exception to the feature-branch rule).

```bash
# Make sure you're on main
git checkout main

# Bump patch version (creates a commit + tag automatically)
# This also clones/pulls homebrew-tap, commits the updated formula, and pushes it
bun pm version patch

# After the release, upgrade locally via Homebrew
brew upgrade staqan-yt
```

### Semantic Versioning (X.Y.Z)

- **Z (patch)** - Bug fixes, minor improvements, documentation updates
- **Y (minor)** - New commands, new features, significant refactoring
- **X (major)** - NEVER bump unless explicitly instructed

**→ See [Git Workflow Guide](docs/development/git-workflow.md#release-process) for detailed release process.**

---

## Related Documentation

- **[README.md](README.md)** - User-facing documentation (Homebrew-focused)
- **[CONTRIBUTING.md](CONTRIBUTING.md)** - Contributor guide for humans
- **[docs/](docs/README.md)** - Comprehensive command reference
- **[docs/development/](docs/development/README.md)** - Development guides hub

---

## Updating This Documentation

### CLAUDE.md

This file is the **core manifesto** - keep it concise:
1. Critical rules (branch strategy, commit format)
2. Quick reference (commands, patterns, locations)
3. Architecture summaries (link to detailed guides)
4. Links to `docs/development/` guides

**DO NOT add detailed tutorials.** Keep under 400 lines.

### Development Guides

Each guide in `docs/development/` covers one topic. Update with:
- Detailed content and examples
- Cross-references to related guides
- Tested code examples

**→ See [docs/development/README.md](docs/development/README.md) for guide philosophy**

---

## Common Pitfalls

**❌ Don't:**
```javascript
const CLIENT_ID = 'hardcoded-id';  // NEVER hardcode credentials
program.command('getVideo');        // Wrong casing (use get-video)
program.command('get-videos <id>'); // Wrong (singular ID with plural name)
async function analyzeSubtitles() { } // Semantic logic belongs elsewhere
```

**✅ Do:**
```javascript
const creds = await loadCredentials(); // From ~/.staqan-yt-cli/
program.command('get-video <id>');     // AWS-style naming
program.command('get-videos <ids...>'); // Plural for batch
async function getVideo() { /* API only */ }
```

---

## Version

See `package.json` for the current version (single source of truth — the number is not duplicated here because it drifts).
