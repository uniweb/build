/**
 * Shared GitHub Actions scaffolding for host adapters' `initCi` hooks.
 *
 * Every scaffolded workflow does the same four things before it diverges:
 * check out, set up the package manager, install, run `uniweb build
 * --host=<name>`. Only the publish step is host-specific. These helpers
 * own the shared prefix so each adapter's file stays readable and a fix
 * to (say) the pnpm setup lands everywhere at once.
 *
 * Everything here returns YAML *fragments* at a known indentation (6
 * spaces — the depth of a step under `jobs.<id>.steps`). Adapters compose
 * them into a full document with a template literal.
 */

/**
 * Checkout + package-manager setup + install, as workflow steps.
 *
 * @param {object} opts
 * @param {'pnpm'|'npm'} [opts.packageManager]
 * @param {string} [opts.nodeVersion]
 * @param {string|null} [opts.pnpmVersion] — null when the project's package.json names its pnpm
 *   (`packageManager`): the action reads it there, and stops at a `version:` beside it.
 * @param {boolean} [opts.checkout] — Include the checkout step (default true).
 * @returns {string} YAML fragment, no trailing newline.
 */
/**
 * Fallback pnpm major, for callers that don't supply one.
 *
 * **Must equal the CLI's `versions.js::PNPM_VERSION`.** This is a copy
 * across a package boundary — `@uniweb/build` cannot import from the CLI,
 * since the dependency runs the other way — and copies drift. This one
 * drifted twice in a week: stale at '11' when the CLI moved to '10', then
 * stale at '10' when it moved back to '11'.
 *
 * The CLI always passes an explicit value, so this never applies on the
 * normal path; it exists for direct API and test callers. Drift is caught
 * by a CLI-side test that generates a workflow *without* passing a version
 * and asserts the emitted major matches `PNPM_VERSION` — i.e. the guard
 * lives at the boundary where the two values have to agree.
 */
const FALLBACK_PNPM_VERSION = '12'

export function setupSteps({
  packageManager = 'pnpm',
  nodeVersion = '22',
  pnpmVersion = FALLBACK_PNPM_VERSION,
  checkout = true,
} = {}) {
  const lines = []
  if (checkout) lines.push('      - uses: actions/checkout@v7')

  // The install command has to match the repo's lockfile: `npm ci` fails
  // outright without package-lock.json, and so does
  // `pnpm install --frozen-lockfile` without pnpm-lock.yaml. Callers must
  // pass the WORKSPACE's package manager (detected from its lockfile),
  // not the one that happened to launch the CLI.
  if (packageManager === 'pnpm') {
    lines.push('      - uses: pnpm/action-setup@v6')
    if (pnpmVersion !== null) {
      lines.push('        with:')
      lines.push(`          version: ${pnpmVersion}`)
    }
    lines.push('      - uses: actions/setup-node@v7')
    lines.push('        with:')
    lines.push(`          node-version: '${nodeVersion}'`)
    lines.push('          cache: pnpm')
    lines.push('      - run: pnpm install --frozen-lockfile')
  } else if (packageManager === 'yarn') {
    lines.push('      - uses: actions/setup-node@v7')
    lines.push('        with:')
    lines.push(`          node-version: '${nodeVersion}'`)
    lines.push('          cache: yarn')
    // Accepted by Yarn 1 and aliased to --immutable by Berry.
    lines.push('      - run: yarn install --frozen-lockfile')
  } else {
    lines.push('      - uses: actions/setup-node@v7')
    lines.push('        with:')
    lines.push(`          node-version: '${nodeVersion}'`)
    lines.push('          cache: npm')
    lines.push('      - run: npm ci')
  }
  return lines.join('\n')
}

/**
 * The `uniweb build` invocation for a package manager + host.
 *
 * @param {object} opts
 * @param {'pnpm'|'npm'} [opts.packageManager]
 * @param {string} opts.host — Adapter name passed to --host.
 * @returns {string}
 */
export function uniwebBuildCommand({ packageManager = 'pnpm', host }) {
  const runner =
    packageManager === 'pnpm' ? 'pnpm exec'
    : packageManager === 'yarn' ? 'yarn exec'
    : 'npx'
  return `${runner} uniweb build --host=${host}`
}

/**
 * The push trigger. Both default-branch names are listed so the workflow
 * fires whether the repo uses 'main' or 'master' — GHA only triggers on a
 * branch that exists, so the unused name is a harmless no-op.
 *
 * @returns {string} YAML fragment for the `on:` block's push trigger.
 */
export function pushTrigger() {
  return `on:
  push:
    # Both names are listed so the workflow fires whether the repo uses
    # 'main' (GitHub's current default) or 'master'. GHA only triggers on
    # a branch that exists, so the unused name is a harmless no-op. Users
    # on a different default (trunk, develop) edit this list directly.
    branches: [main, master]
  workflow_dispatch:`
}

/**
 * A step that comments the deploy URL on the pull request, replacing its
 * own previous comment rather than stacking one per push.
 *
 * Uses `peter-evans/create-or-update-comment` via a find step, which
 * needs no extra token beyond the default GITHUB_TOKEN with
 * `pull-requests: write`.
 *
 * @param {object} opts
 * @param {string} opts.urlExpression — GHA expression yielding the URL.
 * @param {string} opts.hostLabel — Human host name for the comment body.
 * @returns {string} YAML fragment.
 */
export function prCommentStep({ urlExpression, hostLabel }) {
  return `      - name: Find previous preview comment
        uses: peter-evans/find-comment@v3
        id: fc
        with:
          issue-number: \${{ github.event.pull_request.number }}
          comment-author: 'github-actions[bot]'
          body-includes: '<!-- uniweb-preview -->'
      - name: Comment the preview URL
        uses: peter-evans/create-or-update-comment@v4
        with:
          comment-id: \${{ steps.fc.outputs.comment-id }}
          issue-number: \${{ github.event.pull_request.number }}
          edit-mode: replace
          body: |
            <!-- uniweb-preview -->
            **Preview ready** — ${hostLabel}

            ${urlExpression}

            Built from \`\${{ github.event.pull_request.head.sha }}\`.`
}

/**
 * Header comment block for a generated workflow.
 *
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} opts.command — The `uniweb add ci …` line that made it.
 * @param {string[]} [opts.notes] — Extra lines, each prefixed with '# '.
 * @returns {string}
 */
export function workflowHeader({ title, command, notes = [] }) {
  const lines = [`# ${title}`, `# Generated by \`${command}\`. Safe to edit.`]
  if (notes.length) {
    lines.push('#')
    for (const n of notes) lines.push(n ? `# ${n}` : '#')
  }
  return lines.join('\n')
}
