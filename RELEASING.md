# Releases

Source: [kiakimov/opencode-flat-review](https://github.com/kiakimov/opencode-flat-review).
Package: [opencode-flat-review](https://www.npmjs.com/package/opencode-flat-review).

## Version and artifact contract

- `package.json` and the root entries in `package-lock.json` have the same version.
- A stable release `1.0.0` uses the Git tag `v1.0.0`.
- The tag includes the built `dist/gui-experimental.cjs`, so Git installs need no build.
- npm ships only the bundle, package metadata, README and license notices, not development
  dependencies, tests, machine configuration or private checkpoints.
- The GitHub Release attaches the exact `.tgz` published to npm. `latest` is an npm dist-tag;
  it is not a GitHub branch or release alias.

## Initial publication

The first npm publication needs an authenticated maintainer. Prepare the version, run the
checks below and commit the reviewed source and bundle before creating `v1.0.0`.
Run `npm pack --ignore-scripts`, inspect and test the resulting package, publish that `.tgz`
with `npm publish ./opencode-flat-review-1.0.0.tgz --access public --tag latest`, and attach the
same file to the GitHub Release for that tag. Never publish from an uncommitted source tree.

## Subsequent releases

The repository includes
[publish.yml](https://github.com/kiakimov/opencode-flat-review/blob/main/.github/workflows/publish.yml).
It is **manually dispatched against a version tag**, not run on ordinary pushes. This keeps
the initial local publication separate from later automated releases.

Before using it, configure an npm Trusted Publisher for:

- GitHub account: `kiakimov`
- Repository: `opencode-flat-review`
- Workflow: `publish.yml`
- Permission: allow direct `npm publish`

Do not add a long-lived npm token to the repository. Trusted publisher configuration is an
npm account setting, not something the workflow file creates. A new configuration must be
validated by a successful publication within npm's current activation window (currently
two days); configure it when the next version is ready.

For each release:

1. Update `package.json` and the lockfile to the same stable version.
2. Run strict typecheck, unit tests, `npm run test:bundle` and available isolated integration
   checks. Review the changes, including the freshly built bundle.
3. Commit the source and bundle, create the matching `vVERSION` tag and push the commit and tag.
4. Dispatch **Publish** in GitHub Actions, choosing that tag, or run
   `gh workflow run publish.yml --repo kiakimov/opencode-flat-review --ref vVERSION`.

The workflow rejects branches and mismatched versions, checks the committed bundle against a
fresh build, publishes one tarball with npm `latest`, then creates the GitHub Release with that
same tarball. It does not submit to plugin catalogs.

If publication succeeds but release creation fails, do not republish or move the version tag.
Recover the published `.tgz` from npm and attach it to the existing tag's GitHub Release.
An npm name/version cannot be reused.

## Catalog readiness

The package includes a license, description, repository/homepage/issues URLs, installation
instructions and the public `./gui-experimental` export. The GUI API remains experimental;
the README states the tested OpenCode version and the separate multi-repo provider requirement.

No catalog submission is made. The discovery keyword `opencode-plugin` is intentionally
omitted because some community catalogs automatically list packages bearing that keyword.
Add it only when catalog listing is authorized; individual catalogs may have additional
requirements. Public npm packages can still be found by general-purpose search and crawlers.
