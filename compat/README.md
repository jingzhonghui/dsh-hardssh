# DSH compatibility sets

Each `dsh-*.json` here is one **coherent** set of `@deepseek-ai/*` versions to run
the plugin against. `scripts/compat/apply-set.mjs` applies a set to an ephemeral
checkout (devDependencies + workspace `pnpm.overrides`), which is exactly what
`.github/workflows/compat.yml` does per matrix leg.

Rules:

- A set is added only with evidence that `pnpm typecheck`, the test suite, the
  build and `npm pack` all pass against it.
- The declared `engines.dsh` range in `packages/dsh-hardssh/package.json` must
  not be wider than the sets that pass. While `engines.dsh` is declared it alone
  decides DSH compatibility; the `@deepseek-ai/dsh-*` peer ranges and node engine
  are kept in lockstep for package-manager consumers.

## Current state

| Set | Result |
|---|---|
| `dsh-0.4.0-rc.1.json` | ✅ passes `pnpm typecheck`, default tests, build and `npm pack` (the only supported line) |

### Why the 0.3.0-rc.4 set was removed

Plugin `0.3.3` moves its baseline to DSH `0.4.0-rc.1` (Cordis `4.3.0`).
Workspace Files replaced `WorkspaceFileScope.workspaceRoot` with `roots`
bindings and requires an explicit `WorkspaceLocation`; the Workspace storage
domain is version 3 and the registry service is `workspaceRegistry`; the
Workspace UI's Edit workspace dialog added the fourth directory-flow hole
`workspace.dialogs.directoryFlow`. Keeping the old set would therefore be a
false compatibility claim; its manifest remains available in Git history.

### Why the 0.1.x sets were removed

Plugin `0.2.10` moved its baseline to DSH `0.3.0-rc.4`. The 0.2.x/0.3 rewrite
removed surfaces the earlier sets depended on: `@deepseek-ai/dsh-client-runtime`
is gone, the client runs on React 19, `settings.get()` / `settings/updated`
became `settings.describe()` / `settings/document-updated`, `ctx.root` became
`ctx[Context.root]`, and `FileSystem` gained abstract `patchText`, `deleteFile`
and `moveFile`. Keeping the old passing sets in the matrix would therefore be a
false compatibility claim; their manifests remain available in Git history.

### Range notes for 0.4.0-rc.1

- `engines.dsh` is `>=0.4.0-rc.1 <0.5.0-0`; `engines.node` is
  `^24.22.3 || >=26.13.1` (the Node range required by DSH `0.4.0-rc.1`).
- DSH checks requirements with
  `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`.
  `<0.5.0-0` is deliberate: a plain `<0.5.0` would still admit `0.5.0-rc.*`
  under `includePrerelease`.
- The old range `>=0.1.5-rc.1 <0.1.7 || >=0.1.6-alpha.1` happened to pass the
  version check (its unbounded second arm admits newer versions when
  prereleases are included) while the runtime was broken. It was therefore
  replaced by an explicit bounded range tied to the tested set, not used as a
  substitute for compatibility fixes.
- `dsh-0.4.0-rc.1.json` also carries the internal packages the test suite needs
  under pnpm's strict layout (`autoInstallPeers: false`), including
  `@deepseek-ai/dsh-error`, `@deepseek-ai/dsh-native-command`,
  `@deepseek-ai/dsh-fs-patch`, `@deepseek-ai/dsh-client-store`,
  `@deepseek-ai/dsh-client-modules`, `@deepseek-ai/dsh-client-ui-renderer` and
  `@deepseek-ai/dsh-api-session-controller`.
- Cordis `4.3.0` and schemastery `3.21.0` are the versions bundled with the
  verified DSH `0.4.0-rc.1` runtime.

Re-checking a set (or widening the range) is a deliberate, evidence-backed
change: run the matrix locally before changing `engines.dsh`.
