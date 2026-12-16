import { data } from "react-router"
import { getActiveApplicationControls } from "~/db/queries/application-controls.server"
import { getAppAssessments, getAppScopeIds } from "~/db/queries/applications.server"
import { getOracleInstancesForApp, getSnapshotHistory } from "~/db/queries/audit-evidence.server"
import { getOracleAuditSummariesForApp } from "~/db/queries/audit-logging.server"
import { getScreeningEffectsByControlForApp } from "~/db/queries/compliance-auto.server"
import { getDeploymentVerificationForAppWithFetch } from "~/db/queries/deployment-audit.server"
import { getEconomyClassification } from "~/db/queries/economy-classification.server"
import {
	getGitHubAccessChangeLog,
	getGitHubCollaboratorsForApp,
	getGitHubTeamsForApp,
} from "~/db/queries/github-access.server"
import {
	getActiveAcknowledgments,
	getApplicationDetail,
	getGroupAssessmentsForApp,
	getManualGroupsForApp,
	resolveAppNames,
} from "~/db/queries/nais.server"
import { getLatestOracleRoleCriticalityReview, getOracleRoleAssessments } from "~/db/queries/oracle-roles.server"
import { getReportsForApp } from "~/db/queries/reports.server"
import { getRoutineDeadlinesWithControls } from "~/db/queries/routine-deadlines.server"
import { getApplicationDocumentsForReviews, getReviewsForApp, getSectionIdsForApp } from "~/db/queries/routines.server"
import { getRpaUsersForApp } from "~/db/queries/rpa.server"
import { getRulesetsSelectedByApp } from "~/db/queries/rulesets.server"
import { getScreeningProgressForApps, getScreeningQuestionsWithAnswersForApp } from "~/db/queries/screening.server"
import { getScreeningSessionsForApp } from "~/db/queries/screening-sessions.server"
import { getSections } from "~/db/queries/sections.server"
import { getApplicationElements } from "~/db/queries/technology-elements.server"
import { getUserNamesByNavIdents } from "~/db/queries/users.server"
import type { GroupCriticality } from "~/db/schema/applications"
import { getAuthenticatedUser } from "~/lib/auth.server"
import {
	canAccessAppReports,
	canManageApplication,
	hasAnyTeamRole,
	hasReviewReadAccess,
	hasRole,
	isAdmin,
} from "~/lib/authorization.server"
import { computeAutoCompliance } from "~/lib/auto-compliance"
import { resolveGroupNames } from "~/lib/graph.server"
import { logger } from "~/lib/logger.server"
import { type GitHubUserLookupResult, lookupGitHubUsers } from "~/lib/nda-github-users.server"
import { filterInstancesByAccess } from "~/lib/oracle-access.server"
import { getOracleInstances } from "~/lib/oracle-revisjon.server"
import { computeRoutineComplianceCounts } from "~/lib/routine-compliance"
import type { Route } from "./+types/index"

type LoaderArgs = Route.LoaderArgs & {
	params: Route.LoaderArgs["params"] & {
		seksjon?: string
		team?: string
	}
}

export async function loader({ request, params }: LoaderArgs) {
	const appId = params.appId
	if (!appId) throw new Response("Mangler app-ID", { status: 400 })
	const isGitHubAccessTab = new URL(request.url).searchParams.get("fane") === "github-tilganger"

	const user = await getAuthenticatedUser(request)

	const breadcrumbCtx = await (async () => {
		if (params.seksjon && params.team) {
			const { getTeamBreadcrumbContext } = await import("~/lib/breadcrumb-context.server")
			return getTeamBreadcrumbContext(params.seksjon, params.team)
		}
		if (params.seksjon) {
			const { getSectionBreadcrumbContext } = await import("~/lib/breadcrumb-context.server")
			return getSectionBreadcrumbContext(params.seksjon)
		}
		return {}
	})()

	// Run getAppScopeIds in parallel with the detail query so canAccessReports
	// is known before the expensive report/evidence queries fire.
	const [detail, assessmentsResult, appScopeIds] = await Promise.all([
		getApplicationDetail(appId),
		getAppAssessments(appId),
		user ? getAppScopeIds(appId) : Promise.resolve({ devTeamIds: [], sectionIds: [] }),
	])

	if (!detail) throw new Response("Applikasjon ikke funnet", { status: 404 })

	const canAccessReports = user ? canAccessAppReports(user, appScopeIds.sectionIds, appScopeIds.devTeamIds) : false

	// Resolve effective git repository: prefer app-level, fallback to oldest environment with a repo
	// (matches sync job logic: ORDER BY discovered_at ASC LIMIT 1)
	const appRepo = detail.app.gitRepository?.trim() || null
	const envRepo =
		detail.environments
			.filter((e) => e.gitRepository?.trim())
			.sort((a, b) => new Date(a.discoveredAt).getTime() - new Date(b.discoveredAt).getTime())
			.at(0)
			?.gitRepository?.trim() || null
	const effectiveGitRepository = appRepo || envRepo

	// Extract referenced app names from detail (pure computation, no I/O)
	const referencedAppNames = new Set<string>()
	for (const auth of detail.authIntegrations) {
		if (auth.inboundRules) {
			try {
				const rules = JSON.parse(auth.inboundRules) as Array<{ application: string }>
				for (const r of rules) referencedAppNames.add(r.application)
			} catch {
				// Legacy/corrupt inboundRules data — skip gracefully
			}
		}
	}
	for (const rule of detail.accessPolicyRules) {
		referencedAppNames.add(rule.ruleApplication)
	}

	const [
		appElements,
		deadlinesWithControls,
		completedReviews,
		allSections,
		appReports,
		screeningProgressMap,
		screeningSessions,
		screeningEffectsByControl,
		persistedControls,
		appRulesets,
		economyClassification,
		screeningQuestionsWithAnswers,
		knownApps,
		acknowledgmentsRaw,
		oracleInstanceCatalog,
		oracleInstances,
		deploymentVerifications,
		manualGroups,
		groupAssessments,
		githubTeams,
		githubCollaborators,
		githubChangeLog,
		oracleRoleAssessmentsMap,
		latestOracleRoleCriticalityReview,
		effectiveSectionIds,
	] = await Promise.all([
		getApplicationElements(appId),
		getRoutineDeadlinesWithControls(appId),
		getReviewsForApp(appId),
		getSections({ includeArchived: true }),
		canAccessReports ? getReportsForApp(appId) : Promise.resolve([]),
		getScreeningProgressForApps([appId], appScopeIds.sectionIds),
		getScreeningSessionsForApp(appId, user ? isAdmin(user) : false),
		getScreeningEffectsByControlForApp(appId),
		getActiveApplicationControls(appId),
		getRulesetsSelectedByApp(appId),
		getEconomyClassification(appId),
		getScreeningQuestionsWithAnswersForApp(appId),
		resolveAppNames([...referencedAppNames]),
		getActiveAcknowledgments(appId),
		getOracleInstances().catch(() => {
			logger.warn("Kunne ikke hente Oracle-instanslisten for applikasjonsdetaljer", { appId })
			return null
		}),
		canAccessReports ? getOracleInstancesForApp(appId) : Promise.resolve([]),
		getDeploymentVerificationForAppWithFetch(appId),
		getManualGroupsForApp(appId),
		getGroupAssessmentsForApp(appId),
		effectiveGitRepository ? getGitHubTeamsForApp(appId) : Promise.resolve([]),
		effectiveGitRepository ? getGitHubCollaboratorsForApp(appId) : Promise.resolve([]),
		effectiveGitRepository ? getGitHubAccessChangeLog(appId) : Promise.resolve([]),
		getOracleRoleAssessments(appId),
		getLatestOracleRoleCriticalityReview(appId),
		getSectionIdsForApp(appId),
	])

	const githubUsernames = [
		...githubTeams.flatMap((team) => team.members.map((member) => member.username)),
		...githubCollaborators.map((collaborator) => collaborator.username),
	]
	let githubUserLookups = new Map<string, GitHubUserLookupResult>()
	if (isGitHubAccessTab && githubUsernames.length > 0) {
		try {
			githubUserLookups = await lookupGitHubUsers(githubUsernames, { signal: request.signal })
		} catch (error) {
			if (request.signal.aborted) {
				throw error
			}
			logger.warn("Kunne ikke hente visningsnavn for GitHub-brukere fra NDA", error)
		}
	}

	const applicationDocuments = await getApplicationDocumentsForReviews(completedReviews)

	const reviewerNamesPromise = getUserNamesByNavIdents([
		...completedReviews.map((r) => r.createdBy),
		...completedReviews.flatMap((r) => r.followUpPoints.map((p) => p.createdBy)),
		...appReports.map((r) => r.createdBy),
		...screeningSessions.filter((s) => s.archivedBy).map((s) => s.archivedBy as string),
		...applicationDocuments.map((d) => d.uploadedBy),
	])

	// Compute auto-compliance from parallel results
	const autoComplianceMap = computeAutoCompliance(
		(assessmentsResult?.assessments ?? []).map((a) => ({
			controlUuid: a.controlUuid,
			technologyElementId: a.technologyElementId,
			status: null,
		})),
		deadlinesWithControls,
		screeningEffectsByControl,
	)

	const sectionSlugMap = Object.fromEntries(allSections.map((s) => [s.id, s.slug]))

	const sectionById = new Map(allSections.map((s) => [s.id, s]))
	const effectiveSections = effectiveSectionIds
		.map((id) => sectionById.get(id))
		.filter((s): s is NonNullable<typeof s> => s != null)
		.map((s) => ({ id: s.id, name: s.name, slug: s.slug }))
		.sort((a, b) => a.name.localeCompare(b.name, "nb"))

	const routineNameById = new Map(
		deadlinesWithControls
			.filter((d): d is typeof d & { routine: NonNullable<typeof d.routine> } => d.routine != null)
			.map((d) => [d.routine.id, d.routine.name]),
	)

	const assessmentsBase = (assessmentsResult?.assessments ?? []).map((a) => {
		const key = `${a.controlUuid}:${a.technologyElementId ?? "null"}`
		const auto = autoComplianceMap.get(key)
		const coveringRoutines = (auto?.matchingRoutineIds ?? []).map((id) => ({ id, name: routineNameById.get(id) ?? id }))
		return {
			...a,
			autoStatus: auto?.autoStatus ?? null,
			autoReason: auto?.autoStatus != null ? (auto?.reason ?? null) : null,
			effectiveStatus: auto?.autoStatus ?? null,
			establishment: auto?.establishment ?? "not_established",
			routineCompliance: auto?.compliance ?? "not_applicable",
			routinesEstablished: auto?.routinesEstablished ?? 0,
			routinesCompleted: auto?.routinesCompleted ?? 0,
			routinesOverdue: auto?.routinesOverdue ?? 0,
			screeningDetails: auto?.screeningDetails ?? [],
			coveringRoutines,
		}
	})

	const persistedMap = new Map(persistedControls.map((c) => [`${c.controlId}:${c.technologyElementId ?? "null"}`, c]))

	const assessments = assessmentsBase.map((a) => {
		const persisted = persistedMap.get(`${a.controlUuid}:${a.technologyElementId ?? "null"}`)
		return {
			...a,
			applicationControlId: persisted?.id ?? null,
			comment: persisted?.comment ?? null,
			commentUpdatedAt: persisted?.commentUpdatedAt?.toISOString() ?? null,
			commentUpdatedBy: persisted?.commentUpdatedBy ?? null,
		}
	})
	// Routine-based compliance counts — one entry per unique periodic routine
	// (frequency !== null = shown in Rutinestatus + Seksjonsbaserte rutiner).
	// Each routine appears exactly once in deadlinesWithControls (sources are deduplicated).
	const { routinesGjennomfort, routinesIkkeGjennomfort, routinesMaaFolgesOpp, routineCompliancePercent } =
		computeRoutineComplianceCounts(deadlinesWithControls)

	const acknowledgments: Record<string, { comment: string; acknowledgedBy: string; acknowledgedAt: string }> = {}
	for (const ack of acknowledgmentsRaw) {
		acknowledgments[ack.ruleApplication] = {
			comment: ack.comment,
			acknowledgedBy: ack.acknowledgedBy,
			acknowledgedAt: ack.acknowledgedAt.toISOString(),
		}
	}

	const allOracleInstances = oracleInstanceCatalog ?? []
	const accessibleInstanceIds = new Set(
		filterInstancesByAccess(allOracleInstances, user?.groups ?? []).map((i) => i.id),
	)
	const filteredOracleInstances = oracleInstances.filter((i) => accessibleInstanceIds.has(i.instanceId))
	const totalOracleInstanceCount = oracleInstances.length

	const oraclePersistenceInstanceIds = new Set(
		detail.persistence.filter((p) => p.type === "oracle").map((p) => p.oracleInstanceId ?? p.name),
	)
	const orphanInstances = filteredOracleInstances.filter((inst) => !oraclePersistenceInstanceIds.has(inst.instanceId))

	if (orphanInstances.length > 0) {
		const { ensureOraclePersistenceEntries } = await import("~/db/queries/audit-logging.server")
		const newEntries = await ensureOraclePersistenceEntries(
			appId,
			orphanInstances.map((i) => i.instanceId),
			user?.navIdent ?? "system",
		)
		detail.persistence.push(...newEntries)
	}

	const knownOracleInstanceIds = new Set(allOracleInstances.map((i) => i.id))

	// Parallelize oracle sub-queries: snapshot histories and audit summaries
	const [instanceSnapshotHistories, oracleAuditSummaries] = await Promise.all([
		Promise.all(
			filteredOracleInstances.map(async (inst) => {
				const history = await getSnapshotHistory(appId, inst.instanceId)
				return { instanceId: inst.instanceId, history }
			}),
		),
		getOracleAuditSummariesForApp(detail.persistence, knownOracleInstanceIds),
	])

	const naisGroupIds: string[] = []
	for (const auth of detail.authIntegrations) {
		if (auth.groups) {
			const groups = JSON.parse(auth.groups) as string[]
			naisGroupIds.push(...groups)
		}
	}
	const naisGroupIdSet = new Set(naisGroupIds)
	const manualGroupIdSet = new Set(manualGroups.map((g) => g.groupId))

	const ghostGroupIds = groupAssessments
		.filter((a) => !naisGroupIdSet.has(a.groupId) && !manualGroupIdSet.has(a.groupId))
		.map((a) => a.groupId)

	const filteredOracleInstanceIdSet = new Set(filteredOracleInstances.map((i) => i.instanceId))
	const oracleGroupIds = allOracleInstances
		.filter((i) => filteredOracleInstanceIdSet.has(i.id) && i.group !== null)
		.map((i) => i.group as string)

	const allGroupIds = [
		...new Set([...naisGroupIds, ...manualGroups.map((g) => g.groupId), ...ghostGroupIds, ...oracleGroupIds]),
	]

	// Check if app has allowAllUsers enabled (for RPA matching via manual groups)
	const hasAllowAllUsers = detail.authIntegrations.some(
		(auth) => auth.type === "entra_id" && auth.allowAllUsers === true,
	)

	// resolveGroupNames (Graph API) and getRpaUsersForApp (DB query) are independent — run in parallel
	const [groupNames, rpaUsers, reviewerNames] = await Promise.all([
		resolveGroupNames(allGroupIds),
		getRpaUsersForApp(
			[...naisGroupIdSet],
			manualGroups.map((g) => g.groupId),
			hasAllowAllUsers,
		),
		reviewerNamesPromise,
	])

	const assessmentsByGroupId: Record<string, { criticality: GroupCriticality; updatedBy: string; updatedAt: string }> =
		{}
	for (const a of groupAssessments) {
		assessmentsByGroupId[a.groupId] = {
			criticality: a.criticality as GroupCriticality,
			updatedBy: a.updatedBy,
			updatedAt: a.updatedAt.toISOString(),
		}
	}

	const readableReviewIds = new Set(
		user
			? (
					await Promise.all(
						completedReviews.map(async (r) => {
							const canRead = await hasReviewReadAccess(
								user,
								{ applicationId: r.applicationId, sectionId: r.sectionId ?? "" },
								appScopeIds.devTeamIds,
							)
							return canRead ? r.id : null
						}),
					)
				).filter((id): id is string => id !== null)
			: [],
	)

	return data({
		...breadcrumbCtx,
		app: detail.app,
		effectiveGitRepository,
		environments: detail.environments,
		persistence: detail.persistence,
		oracleAuditSummaries,
		oracleDataUnavailable:
			oracleInstanceCatalog === null && (oraclePersistenceInstanceIds.size > 0 || totalOracleInstanceCount > 0),
		oracleRoleAssessments: oracleRoleAssessmentsMap,
		latestOracleRoleCriticalityReview: (() => {
			if (!latestOracleRoleCriticalityReview) return null
			const { reviewId, routineId, sectionId, title, reviewedAt } = latestOracleRoleCriticalityReview
			const sectionSlug = sectionId ? sectionSlugMap[sectionId] : null
			const gjennomgangUrl = sectionSlug
				? `/seksjoner/${sectionSlug}/rutiner/${routineId}/gjennomgang/${reviewId}`
				: null
			return { reviewId, title, reviewedAt: reviewedAt.toISOString(), gjennomgangUrl }
		})(),
		deploymentVerifications: deploymentVerifications.map((v) => ({
			...v,
			periodFrom: v.periodFrom.toISOString(),
			periodTo: v.periodTo.toISOString(),
			lastDeploymentAt: v.lastDeploymentAt?.toISOString() ?? null,
			fetchedAt: v.fetchedAt.toISOString(),
			lastSyncAttemptedAt: v.lastSyncAttemptedAt?.toISOString() ?? null,
			createdAt: v.createdAt.toISOString(),
			updatedAt: v.updatedAt.toISOString(),
		})),
		authIntegrations: detail.authIntegrations,
		manualGroups: manualGroups.map((g) => ({ ...g, createdAt: g.createdAt.toISOString() })),
		groupNames,
		assessmentsByGroupId,
		naisGroupIds: [...naisGroupIdSet],
		ghostGroupIds,
		rpaUsers: rpaUsers.map((u) => ({ ...u, syncedAt: u.syncedAt.toISOString() })),
		accessPolicyRules: detail.accessPolicyRules,
		teams: detail.teams,
		effectiveSections,
		primaryApp: detail.primaryApp,
		linkedApps: detail.linkedApps,
		appElements,
		routineDeadlines: deadlinesWithControls,
		completedReviews: completedReviews.map((r) => ({
			...r,
			createdByName: reviewerNames.get(r.createdBy.trim().toUpperCase()) ?? null,
			canRead: readableReviewIds.has(r.id),
			followUpPoints: r.followUpPoints.map((p) => ({
				...p,
				createdByName: reviewerNames.get(p.createdBy.trim().toUpperCase()) ?? null,
			})),
		})),
		applicationDocuments: applicationDocuments.map((d) => ({
			...d,
			uploadedAt: d.uploadedAt.toISOString(),
			uploadedByName: reviewerNames.get(d.uploadedBy.trim().toUpperCase()) ?? null,
		})),
		sectionSlugMap,
		canAdmin: user ? isAdmin(user) : false,
		canManageApp: user ? canManageApplication(user, appScopeIds.devTeamIds) : false,
		// Positivt tilgangsflagg: admin og teammedlemmer uten revisor-rolle kan starte/fortsette gjennomganger.
		// buildEffectiveAuth undertrykker revisor-rollen for effektive admins (admin-modus aktiv),
		// så !hasRole(user, "auditor") er false kun for rene revisorer — ikke for admins med admin-modus på.
		canManageReviews: user
			? !hasRole(user, "auditor") && (isAdmin(user) || appScopeIds.devTeamIds.some((id) => hasAnyTeamRole(user, id)))
			: false,
		canAccessReports,
		knownApps,
		acknowledgments,
		compliance: {
			percent: routineCompliancePercent,
			hasScreeningAnswers: assessmentsResult?.hasScreeningAnswers ?? false,
			screeningProgress: screeningProgressMap.get(appId) ?? { answered: 0, total: 0 },
			routinesGjennomfort,
			routinesIkkeGjennomfort,
			routinesMaaFolgesOpp,
		},
		assessments,
		appReports: canAccessReports
			? appReports.map((r) => ({
					id: r.id,
					name: r.name,
					createdAt: r.createdAt.toISOString(),
					createdBy: r.createdBy,
					createdByName: reviewerNames.get(r.createdBy.trim().toUpperCase()) ?? null,
					reportBucketPath: r.reportBucketPath,
				}))
			: [],
		screeningSessions: screeningSessions.map((s) => ({
			id: s.id,
			title: s.title,
			status: s.status,
			completedAt: s.completedAt?.toISOString() ?? null,
			completedBy: s.completedBy,
			createdAt: s.createdAt.toISOString(),
			createdBy: s.createdBy,
			archivedAt: s.archivedAt?.toISOString() ?? null,
			archivedBy: s.archivedBy ?? null,
			archivedByName: s.archivedBy ? (reviewerNames.get(s.archivedBy.trim().toUpperCase()) ?? null) : null,
			archiveReason: s.archiveReason ?? null,
			participants: s.participants.map((p) => ({
				userIdent: p.userIdent,
				userName: p.userName,
			})),
		})),
		oracleInstances: canAccessReports
			? filteredOracleInstances.map((inst) => ({
					...inst,
					configuredAt: inst.configuredAt.toISOString(),
					latestSnapshot: inst.latestSnapshot
						? {
								...inst.latestSnapshot,
								fetchedAt: inst.latestSnapshot.fetchedAt.toISOString(),
							}
						: null,
				}))
			: [],
		totalOracleInstanceCount: canAccessReports ? totalOracleInstanceCount : 0,
		instanceSnapshotHistories: canAccessReports
			? (() => {
					const oracleInstanceMetaById = new Map(allOracleInstances.map((i) => [i.id, i]))
					return instanceSnapshotHistories.map(({ instanceId, history }) => {
						const meta = oracleInstanceMetaById.get(instanceId)
						return {
							instanceId,
							instanceName: meta?.name ?? instanceId.toUpperCase(),
							instanceType: meta?.type ?? null,
							instanceGroup: meta?.group ?? null,
							snapshots: history.map((s) => ({
								id: s.id,
								overallStatus: s.overallStatus,
								collectedAt: s.collectedAt.toISOString(),
								fetchedAt: s.fetchedAt.toISOString(),
								fetchedBy: s.fetchedBy,
							})),
						}
					})
				})()
			: [],
		githubAccess: {
			teams: githubTeams.map((t) => ({
				...t,
				members: t.members.map((member) => {
					const lookup = githubUserLookups.get(member.username)
					return {
						...member,
						displayName: lookup?.found ? lookup.displayName : null,
						navIdent: lookup?.found ? lookup.navIdent : null,
					}
				}),
				syncedAt: t.syncedAt.toISOString(),
			})),
			collaborators: githubCollaborators.map((c) => {
				const lookup = githubUserLookups.get(c.username)
				return {
					...c,
					displayName: lookup?.found ? lookup.displayName : null,
					navIdent: lookup?.found ? lookup.navIdent : null,
					syncedAt: c.syncedAt.toISOString(),
				}
			}),
			changeLog: githubChangeLog.map((e) => ({
				...e,
				performedAt: e.performedAt.toISOString(),
			})),
		},
		appRulesets,
		economyClassification: economyClassification
			? {
					isEconomySystem: economyClassification.isEconomySystem,
					economySystemType: economyClassification.economySystemType ?? null,
					justification: economyClassification.justification,
					validUntil: economyClassification.validUntil.toISOString(),
				}
			: null,
		screeningQuestionsWithAnswers: screeningQuestionsWithAnswers.map((q) => ({
			id: q.id,
			questionText: q.questionText,
			description: q.description,
			sectionId: q.sectionId,
			displayOrder: q.displayOrder,
			answerType: q.answerType,
			answer: q.answer,
			answeredBy: q.answeredBy,
			answeredAt: q.answeredAt?.toISOString() ?? null,
		})),
	})
}
