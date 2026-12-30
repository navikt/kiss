import { ROOT_CONTEXT, SpanStatusCode } from "@opentelemetry/api"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SYNC_JOB_TYPES } from "~/lib/sync-job-types"
import { startUnifiedScheduler, stopUnifiedScheduler } from "~/lib/unified-scheduler.server"

const mocks = vi.hoisted(() => ({
	startActiveSpan: vi.fn(),
	auditSummary: vi.fn(),
	deploymentAudit: vi.fn(),
	cleanup: vi.fn(),
	lastFinished: vi.fn(),
}))

vi.mock("@opentelemetry/api", async (importOriginal) => {
	const api = await importOriginal<Record<string, unknown>>()
	return { ...api, trace: { getTracer: () => ({ startActiveSpan: mocks.startActiveSpan }) } }
})
vi.mock("~/db/connection.server", () => ({ logPoolStats: vi.fn() }))
vi.mock("~/db/queries/sync-jobs.server", () => ({
	getLastFinishedSyncJobAt: mocks.lastFinished,
	markStaleRunningSyncJobsAsFailed: mocks.cleanup,
}))
vi.mock("~/lib/entra-team-sync-jobs.server", () => ({ runTrackedEntraTeamMemberSync: vi.fn() }))
vi.mock("~/lib/audit-summary-scheduler.server", () => ({ runAuditSummarySync: mocks.auditSummary }))
vi.mock("~/lib/deployment-audit-scheduler.server", () => ({ runDeploymentAuditSync: mocks.deploymentAudit }))
vi.mock("~/lib/logger.server", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

function createSpan() {
	return { end: vi.fn(), recordException: vi.fn(), setStatus: vi.fn() }
}

describe("scheduler job tracing", () => {
	const spans = new Map<string, ReturnType<typeof createSpan>>()

	beforeEach(() => {
		vi.resetAllMocks()
		vi.useFakeTimers()
		spans.clear()
		mocks.cleanup.mockResolvedValue({ jobIds: [] })
		mocks.startActiveSpan.mockImplementation(async (name, _options, _context, run) => {
			const span = createSpan()
			spans.set(name, span)
			return run(span)
		})
		for (const flag of [
			"ENABLE_NAIS_SYNC",
			"ENABLE_COMPLIANCE_SYNC",
			"ENABLE_RPA_SYNC",
			"ENABLE_ENTRA_TEAM_SYNC",
			"ENABLE_SYNC_JOB_RETENTION_CLEANUP",
			"ENABLE_GITHUB_ACCESS_SYNC",
		]) {
			vi.stubEnv(flag, "false")
		}
		vi.stubEnv("ENABLE_AUDIT_SUMMARY_SYNC", "true")
		vi.stubEnv("ENABLE_DEPLOYMENT_AUDIT_SYNC", "true")
	})

	afterEach(() => {
		stopUnifiedScheduler()
		vi.useRealTimers()
		vi.unstubAllEnvs()
	})

	it("runs each job under its own root span and closes the failed span before the next job", async () => {
		const failure = new Error("Oracle unavailable")
		mocks.auditSummary.mockRejectedValue(failure)

		startUnifiedScheduler()
		await vi.advanceTimersToNextTimerAsync()

		expect([...spans.keys()]).toEqual([
			"scheduler.stale-sync-job-cleanup",
			"scheduler.audit-summary-sync",
			"scheduler.deployment-audit-sync",
		])
		expect(mocks.startActiveSpan.mock.calls.map((call) => call[2])).toEqual(Array(3).fill(ROOT_CONTEXT))
		expect(spans.get("scheduler.audit-summary-sync")?.recordException).toHaveBeenCalledWith(failure)
		expect(spans.get("scheduler.audit-summary-sync")?.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR })
		for (const span of spans.values()) {
			expect(span.end).toHaveBeenCalledOnce()
		}
		expect(mocks.deploymentAudit).toHaveBeenCalledOnce()
		expect(spans.get("scheduler.audit-summary-sync")?.end).toHaveBeenCalledBefore(mocks.deploymentAudit)
	})

	it("does not start spans for disabled jobs or jobs that are not due", async () => {
		mocks.lastFinished.mockImplementation(async (type) =>
			type === SYNC_JOB_TYPES.AUDIT_SUMMARY_SYNC ? new Date() : null,
		)
		vi.stubEnv("ENABLE_DEPLOYMENT_AUDIT_SYNC", "false")

		startUnifiedScheduler()
		await vi.advanceTimersToNextTimerAsync()

		expect([...spans.keys()]).toEqual(["scheduler.stale-sync-job-cleanup"])
		expect(mocks.auditSummary).not.toHaveBeenCalled()
		expect(mocks.deploymentAudit).not.toHaveBeenCalled()
	})
})
