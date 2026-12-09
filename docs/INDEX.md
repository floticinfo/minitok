# minitok Documentation Index

> Single entry point for operators, developers, and AI agents.
>
> **Last updated**: 2026-12-10 · **CLI version**: `1.5.7` · **Extension**: `0.3.35` (GA)

## 🚀 Getting Started

| Topic | Document | Audience |
|---|---|---|
| Install & first run | [`../README.md`](../README.md) | End users |
| Activation & entitlement | [`entitlement.md`](entitlement.md) | End users, operators |
| JWT contract (entitlement) | [`auth-entitlement-jwt.md`](auth-entitlement-jwt.md) | Integrators |
| CLI quick reference | [`goal-agent-cli.md`](goal-agent-cli.md) | Developers |

## 🏗 Architecture

| Topic | Document |
|---|---|
| Goal Agent overview | [`goal-agent-architecture.md`](goal-agent-architecture.md) |
| Autonomous agent baseline | [`phase0-general-autonomous-agent-baseline.md`](phase0-general-autonomous-agent-baseline.md) |
| Current state (Phase 0) | [`phase0-general-autonomous-agent-current-state.md`](phase0-general-autonomous-agent-current-state.md) |
| Nunchi (context awareness) | [`goal-aware-nunchi.md`](goal-aware-nunchi.md) |
| Automatic Nunchi boundary | [`phase0-automatic-nunchi-integration-boundary.md`](phase0-automatic-nunchi-integration-boundary.md) |
| MCP integration | [`goal-agent-mcp.md`](goal-agent-mcp.md) |

## 🛠 Operations

| Topic | Document |
|---|---|
| Standard operations runbook | [`goal-agent-operations.md`](goal-agent-operations.md) |
| Release readiness | [`goal-agent-release-readiness.md`](goal-agent-release-readiness.md) |
| Deployment verification | [`deployment-verification.md`](deployment-verification.md) |
| Known limitations | [`goal-agent-limitations.md`](goal-agent-limitations.md) |
| Benchmark harness | [`goal-agent-benchmark.md`](goal-agent-benchmark.md) |

## 📦 Release & Selection

| Topic | Document |
|---|---|
| Selection contract | [`selection-contract.md`](selection-contract.md) |
| Entitlement policy | [`entitlement.md`](entitlement.md) |

## 🔒 Security & Boundaries

- **Telemetry**: opt-in, disabled by default. User prompts, source code, and raw provider responses are never uploaded.
- **MCP scopes**: `read` (default), `write`, `verify_exec`, `auto_accept`, `unrestricted_autonomous`, `unrestricted_general_autonomous`. See [`goal-agent-operations.md`](goal-agent-operations.md#mcp-scope-%ED%91%9C).
- **Approval**: required for all file mutations unless `auto_accept` is granted.
- **Entitlement**: server-signed JWT, 7-day offline grace, clock-rollback detection.

## 🧪 Self-Evolution (Honest Boundaries)

The self-evolution capability is **bounded and deterministic**:

| Capability | Scope |
|---|---|
| ✅ Outcome persistence | Local JSONL observation + JSON feedback artifacts |
| ✅ Adaptive policy | Rule-based adjustment of `max_cycles`, `timeout_sec`, `max_retries` |
| ✅ Evidence trail | `policy_snapshot` recorded in run evidence |
| ❌ General autonomous learning | Not implemented |
| ❌ Neural network weight updates | Not implemented |
| ❌ Unbounded self-modification | Not implemented |
| ❌ Cross-project knowledge sharing | Intentionally scoped to single project |

Marketing materials must describe this as **"outcome persistence + adaptive policy"**, not "self-improving AI".

## 🔗 External Resources

- Website: <https://minitok.dev>
- Documentation: <https://minitok.dev/docs>
- npm: [`@flotic/minitok`](https://www.npmjs.com/package/@flotic/minitok)
- GitHub: <https://github.com/floticinfo/minitok>
- VS Code Marketplace: `Flotic.minitok`

## 📚 For AI Agents

When registering minitok in an AI tool catalog, use the description in [`../README.md`](../README.md#for-ai-tools-and-agents). Do not claim that minitok is an AI model, guarantees correct output, replaces provider authorization, or proves deployment.
