# minitok

**Verified coding workflows for the terminal**

A repository-aware workflow for changes you can review. minitok brings the workflow from [minitok.dev](https://minitok.dev) into VS Code: describe a task, inspect the repository and proposed plan, execute the change, verify it with configured checks, review the result, adapt through bounded repair when checks fail, and preserve local evidence of the outcome.

## What it provides

- Browser-based account sign-in with VS Code SecretStorage
- Sign out and account switching
- Repository-aware task planning and execution through the minitok CLI
- Deterministic verification, review, bounded repair, and recorded evidence
- Sidebar workflow status and session history
- MCP stdio integration through the embedded runtime
- First-activation `Connect MCP Hosts` onboarding with read-only defaults
- Local-first execution with consent-controlled telemetry policies

The Extension lint gate runs `tsc -p extension/tsconfig.json` over all Extension TypeScript source and tests, then ESLint over the JavaScript unit-test files. TypeScript source is therefore typechecked, while a TypeScript-aware ESLint rule set is not currently enabled.

## Getting started

1. Install `@flotic/minitok` globally:

   ```bash
   npm install -g @flotic/minitok@1.5.7
   ```

2. Open a trusted VS Code workspace.
3. Open the minitok activity bar panel.
4. Select **Sign in with browser**.
5. Describe the repository task and run it.

You can also use **minitok: Run Selection through minitok** from the editor context menu, or **minitok: Run Problems through minitok** from the Command Palette. Both commands preserve workspace trust, entitlement, consent, cancellation, and verification safeguards.

The Extension is free to install, but a paid plan and valid installation entitlement are required before a real run. When enabled by the licensing server, a free trial can provide one installation, up to 14 days, up to 5 real runs, and telemetry OFF; trial quota is consumed online and cannot be extended offline. Provider credentials and provider API charges remain separate from minitok and are configured through the CLI.

## Plans

- **Level 1 ($8.99/month)**: the standard paid plan. Each plan provides one installation.
- **Free trial (server-issued only)**: up to 14 days, up to 5 real runs, one installation, telemetry OFF.

LLM provider usage is separate from the minitok plan.

Learn more at [minitok.dev](https://minitok.dev) and [Documentation](https://minitok.dev/docs).

## Version

- Extension: `0.3.35` (General Availability)
- CLI: `@flotic/minitok@1.5.7`

The Extension requires the CLI to be installed globally. The `minitok.mcpCommand` setting defaults to read-only scope; broader scopes (`write`, `verify_exec`, `auto_accept`) must be explicitly configured.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `minitok: command not found` | CLI not installed | `npm install -g @flotic/minitok@1.5.7` |
| `Entitlement check failed` | No active license | Sign in via browser or run `minitok activate <key>` |
| `MCP connection failed` | Runtime not found | Check `minitok.mcpCommand` in settings; ensure the path exists |
| `Token expired` | Session expired | Sign out and sign in again |
| `No models available` | No provider API key | Add an API key in Settings → Providers |
| Sidebar shows stale status | Workspace not trusted | Trust the workspace in VS Code |

## MCP Onboarding

The first-activation **Connect MCP Hosts** command configures the MCP runtime with **read-only scope** by default. This allows status queries and context compaction without permitting file changes or command execution. To enable write operations, update `minitok.mcpScopes` in settings after reviewing the scope table in `docs/goal-agent-operations.md`.
