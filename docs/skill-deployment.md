# Canonical skill deployment

## Private Windows deployment

Start with a verified, extracted portable release. Run
`node scripts/prepare-local-router.mjs --prepare <new-private-directory>`
from its root. The destination must be new and outside the release. Keep
it private. It contains a generated loopback credential. Never distribute
that directory or add its contents to Git. Check it with
`node scripts/prepare-local-router.mjs --verify <private-directory>`.
This only prepares files. It does not activate a plugin or grant hook trust.

Use the prepared marketplace and the complete adjacent `standalone-skill`
as one release. Verify all files against the staged trees before activation.
Keep the previous release for rollback. Do not merge old identity, writer or
slot scripts into the new skill. Use the installed plugin root for the
settings service and its scheduled task. Confirm the authenticated
`router-settings-http.mjs --check` response and the actual host hook source
before releasing the update. Run
`node scripts/prepare-local-router.mjs --audit-installed <private-directory>`
from the verified extracted root to compare both installed trees against the
private deployment. A missing, extra or modified file fails the audit.
Never copy local HTTP credentials to the skill.

The active canonical skill is `~/.codex/skills/codex-multimodel-subagent-router`. Keep SKILL.md, agents/, scripts/, references/ and required docs/ together. Exclude the generated codex-plugin/ subtree; its SKILL.md would create duplicate discovery.

Use the generated plugin bundle as the migration source. The [identity migration tool](identity-migration.md) stages SKILL.pending.md and activates it only after disabling the old plugin and renaming the old discovery entry to SKILL.legacy-disabled.md. Keep the old directory and scripts in place for in-flight absolute references. Do not copy, move or reset the legacy LocalAppData state root.

Runtime source remains bound to the executing module root (or an explicit test/dependency override). A current new plugin cache uses its own source; in-flight references to old scripts continue to use the old source. Renaming does not introduce another source resolver or change backend selection.
