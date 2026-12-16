import { beforeEach, describe, expect, it, vi } from "vitest"
import { getSnapshotHistory } from "~/db/queries/audit-evidence.server"
import { getOracleAuditSummariesForApp } from "~/db/queries/audit-logging.server"
import { getOracleInstances } from "~/lib/oracle-revisjon.server"
import { loader } from "../loader.server"

const { app, persistence, cachedSummaries } = vi.hoisted(() => ({
	app: { name: "test-applikasjon" },
	persistence: [
		{ id: "persistence-oracle", type: "oracle", name: "test-oracle", oracleInstanceId: "test-oracle" },
		{ id: "persistence-postgres", type: "postgres", name: "test-postgres", oracleInstanceId: null },
	],
	cachedSummaries: { "persistence-oracle": { conclusion: "ok" } },
}))

vi.mock("~/db/queries/application-controls.server", () => ({ getActiveApplicationControls: () => [] }))
vi.mock("~/db/queries/applications.server", () => ({
	getAppAssessments: () => null,
	getAppScopeIds: () => ({ sectionIds: [], devTeamIds: [] }),
}))
vi.mock("~/db/queries/audit-evidence.server", () => ({
	getOracleInstancesForApp: () => [
		{ instanceId: "test-oracle", configuredAt: new Date("2026-01-01"), latestSnapshot: null },
	],
	getSnapshotHistory: vi.fn(async () => []),
}))
vi.mock("~/db/queries/audit-logging.server", () => ({
	getOracleAuditSummariesForApp: vi.fn(async () => cachedSummaries),
}))
vi.mock("~/db/queries/compliance-auto.server", () => ({ getScreeningEffectsByControlForApp: () => new Map() }))
vi.mock("~/db/queries/deployment-audit.server", () => ({ getDeploymentVerificationForAppWithFetch: () => [] }))
vi.mock("~/db/queries/economy-classification.server", () => ({ getEconomyClassification: () => null }))
vi.mock("~/db/queries/github-access.server", () => ({
	getGitHubAccessChangeLog: () => [],
	getGitHubCollaboratorsForApp: () => [],
	getGitHubTeamsForApp: () => [],
}))
vi.mock("~/db/queries/nais.server", () => ({
	getActiveAcknowledgments: () => [],
	getApplicationDetail: () => ({ app, persistence, environments: [], authIntegrations: [], accessPolicyRules: [] }),
	getGroupAssessmentsForApp: () => [],
	getManualGroupsForApp: () => [],
	resolveAppNames: () => ({}),
}))
vi.mock("~/db/queries/oracle-roles.server", () => ({
	getLatestOracleRoleCriticalityReview: () => null,
	getOracleRoleAssessments: () => ({}),
}))
vi.mock("~/db/queries/reports.server", () => ({ getReportsForApp: () => [] }))
vi.mock("~/db/queries/routine-deadlines.server", () => ({ getRoutineDeadlinesWithControls: () => [] }))
vi.mock("~/db/queries/routines.server", () => ({
	getApplicationDocumentsForReviews: () => [],
	getReviewsForApp: () => [],
	getSectionIdsForApp: () => [],
}))
vi.mock("~/db/queries/rpa.server", () => ({ getRpaUsersForApp: () => [] }))
vi.mock("~/db/queries/rulesets.server", () => ({ getRulesetsSelectedByApp: () => [] }))
vi.mock("~/db/queries/screening.server", () => ({
	getScreeningProgressForApps: () => new Map(),
	getScreeningQuestionsWithAnswersForApp: () => [],
}))
vi.mock("~/db/queries/screening-sessions.server", () => ({ getScreeningSessionsForApp: () => [] }))
vi.mock("~/db/queries/sections.server", () => ({ getSections: () => [] }))
vi.mock("~/db/queries/technology-elements.server", () => ({ getApplicationElements: () => [] }))
vi.mock("~/db/queries/users.server", () => ({ getUserNamesByNavIdents: () => Promise.resolve(new Map()) }))
vi.mock("~/lib/auth.server", () => ({
	getAuthenticatedUser: () => ({ navIdent: "Z990001", groups: [] }),
}))
vi.mock("~/lib/authorization.server", () => ({
	canAccessAppReports: () => true,
	canManageApplication: () => false,
	hasAnyTeamRole: () => false,
	hasReviewReadAccess: () => false,
	hasRole: () => false,
	isAdmin: () => false,
}))
vi.mock("~/lib/graph.server", () => ({ resolveGroupNames: () => ({}) }))
vi.mock("~/lib/logger.server", () => ({ logger: { warn: vi.fn() } }))
vi.mock("~/lib/nda-github-users.server", () => ({ lookupGitHubUsers: vi.fn() }))
vi.mock("~/lib/oracle-revisjon.server", () => ({ getOracleInstances: vi.fn() }))

async function loadDetails() {
	const result = await loader({
		request: new Request("http://localhost/applikasjoner/test-app/detaljer"),
		params: { appId: "test-app" },
	} as Parameters<typeof loader>[0])
	return result.data
}

describe("application details when loading Oracle instances", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("returns the other details and cached summaries when Oracle-revisjon returns 503", async () => {
		vi.mocked(getOracleInstances).mockRejectedValueOnce(new Error("oracle-revisjon request failed: 503"))

		expect(await loadDetails()).toMatchObject({
			app,
			persistence,
			oracleAuditSummaries: cachedSummaries,
			oracleDataUnavailable: true,
			oracleInstances: [],
			instanceSnapshotHistories: [],
		})
		expect(getOracleAuditSummariesForApp).toHaveBeenCalledWith(persistence, new Set())
		expect(getSnapshotHistory).not.toHaveBeenCalled()
	})

	it("does not report an outage when the Oracle API returns an empty list", async () => {
		vi.mocked(getOracleInstances).mockResolvedValueOnce([])

		expect(await loadDetails()).toMatchObject({
			oracleDataUnavailable: false,
			oracleInstances: [],
		})
	})
})
