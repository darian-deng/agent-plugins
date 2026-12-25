# agent-plugins

Personal multi-plugin repository for `oh-my-pi` (OMP) plugins. Routine fixes, hotfixes, and small updates develop directly on `main` (no feature branch required); medium/large `omp-feat-flow` features may optionally self-host via `omp-feat-flow` PRs merged into `main`.

## Git & Push

- Wait for explicit developer instruction before running `git commit` or `git push` — passing tests never authorize committing.
- Push using `darian-deng` credentials when asked to push; plain `git push` fails with HTTP 403 (`Permission denied to dariandeng`) because `osxkeychain` holds the `dariandeng` work account. Do not change global `gh` auth, modify remotes, or print tokens:

```bash
git pull --rebase origin main
git -c credential.helper= \
    -c 'credential.helper=!f() { echo username=darian-deng; echo "password=$(gh auth token --user darian-deng)"; }; f' \
    push origin main
```

- Install repository git hooks once after cloning:

```bash
sh scripts/setup-hooks.sh
```

## Multi-Plugin Layout & Versioning

- Keep the multi-plugin repository layout under `plugins/<name>/` and register every published plugin in `.omp-plugin/marketplace.json` (`darian-omp-plugins`), even when only one plugin is active.
- Bump the plugin version in both `plugins/<name>/package.json` and `.omp-plugin/marketplace.json` before staging any pushed change — otherwise `omp plugin update` detects no change (CI checks version parity).
- Choose the version bump by change type rather than bumping minor by habit:
  - `fix` / `docs` / `chore` → **patch** (`0.15.0` → `0.15.1`), including bug fixes that tighten or relax behavior contracts.
  - `feat` / `refactor!` → **minor** (`0.15.0` → `0.16.0`), reserved for new capabilities or breaking refactors.

## Evidence Discipline

- Search local code, docs, or primary external sources before asserting that a feature or behavior is unsupported; label unverified claims as assumptions.
- Cite concrete new evidence when reversing a technical stance, and state the specific basis when holding one.
