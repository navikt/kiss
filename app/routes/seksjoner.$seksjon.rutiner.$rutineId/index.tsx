import { DownloadIcon } from "@navikt/aksel-icons"
import {
	BodyShort,
	Box,
	Button,
	Detail,
	Dialog,
	Heading,
	HStack,
	Label,
	LocalAlert,
	Modal,
	ReadMore,
	Select,
	Table,
	Tag,
	VStack,
} from "@navikt/ds-react"
import { useRef, useState } from "react"
import { data, Form, Link, redirect, useFetcher, useLoaderData, useNavigation } from "react-router"
import { ApproveReplaceModal } from "~/components/ApproveReplaceModal"
import { FrequencyDisplay } from "~/components/FrequencyDisplay"
import { PrioritySelect } from "~/components/PrioritySelect"
import { PriorityTag } from "~/components/PriorityTag"
import { RouteErrorBoundary } from "~/components/RouteErrorBoundary"
import { UserDisplayName } from "~/components/UserDisplayName"
import { getAuditLogForEntities, getAuditLogForEntity } from "~/db/queries/audit.server"
import { getRoutineIdsMissingApplicationLink } from "~/db/queries/routine-application-links.server"
import {
	approveRoutine,
	archiveRoutine,
	calculateDeadline,
	copyRoutine,
	copyRoutineToSection,
	getActivityStepIdsForRoutine,
	getAppsRequiringRoutine,
	getEffectiveLastReviewDate,
	getReviewsForRoutine,
	getRoutine,
	getRoutineFollowUpApplicationIds,
	getRoutineNamesByIds,
	isOverdue,
	replaceRoutine,
	updateRoutinePriority,
} from "~/db/queries/routines.server"
import { getScreeningQuestion } from "~/db/queries/screening.server"
import { getSectionBySlug, getSections } from "~/db/queries/sections.server"
import { getUserNamesByNavIdents } from "~/db/queries/users.server"
import {
	type DataClassification,
	dataClassificationLabels,
	type GroupAccessClassification,
	type GroupCriticality,
	groupAccessClassificationLabels,
	groupCriticalityLabels,
	type PersistenceType,
	persistenceTypeLabels,
} from "~/db/schema/applications"
import { activityTypeLabels } from "~/lib/activity-types"
import { getAuthenticatedUser, requireAuthenticatedUser } from "~/lib/auth.server"
import { canApproveRoutine, hasAnySectionRole, isAdmin, requireAnySectionRole } from "~/lib/authorization.server"
import { renderMarkdown } from "~/lib/markdown.server"
import type { RoutineFrequency } from "~/lib/routine-frequencies"
import type { Route } from "./+types/index"

const stepComponentLabels: Record<string, string> = {
	notater: "Notater",
	lenker: "Lenker",
	vedlegg: "Vedlegg",
}

const auditActionLabels: Record<string, string> = {
	routine_created: "Rutine opprettet",
	routine_updated: "Rutine oppdatert",
	routine_deleted: "Rutine slettet",
	routine_archived: "Rutine arkivert",
	routine_unarchived: "Rutine reaktivert",
	routine_approved: "Rutine godkjent",
	routine_copied: "Kopiert fra annen rutine",
	routine_copied_cross_section: "Kopiert til/fra annen seksjon",
	routine_replaced: "Erstattet gammel rutine",
	routine_priority_changed: "Prioritet endret",
	routine_attachment_uploaded: "Vedlegg lastet opp",
	routine_technology_element_added: "Teknologi koblet til",
	routine_technology_element_removed: "Teknologi frakoblet",
	routine_control_added: "Kontroll koblet til",
	routine_control_removed: "Kontroll frakoblet",
	routine_persistence_link_added: "Lagringspunkt lagt til",
	routine_persistence_link_removed: "Lagringspunkt fjernet",
	routine_group_classification_link_added: "Gruppeklassifisering lagt til",
	routine_group_classification_link_removed: "Gruppeklassifisering fjernet",
	routine_oracle_role_criticality_link_added: "Oracle-rollekritikalitet lagt til",
	routine_oracle_role_criticality_link_removed: "Oracle-rollekritikalitet fjernet",
	routine_screening_question_added: "Screeningspørsmål koblet til",
	routine_screening_question_removed: "Screeningspørsmål frakoblet",
	routine_checklist_step_created: "Sjekklistepunkt opprettet",
	routine_checklist_step_updated: "Sjekklistepunkt endret",
	routine_checklist_step_archived: "Sjekklistepunkt arkivert",
	routine_activity_link_added: "Aktivitet koblet til",
}

function formatDate(date: string | Date | null): string {
	if (!date) return "—"
	return new Date(date).toLocaleDateString("nb-NO")
}

function formatDateTime(date: string | Date | null): string {
	if (!date) return "—"
	return new Date(date).toLocaleDateString("nb-NO", {
		day: "numeric",
		month: "short",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	})
}

export async function loader({ request, params }: Route.LoaderArgs) {
	const { seksjon, rutineId } = params
	if (!seksjon || !rutineId) {
		throw data({ message: "Mangler parametere" }, { status: 400 })
	}

	const user = await getAuthenticatedUser(request)
	const section = await getSectionBySlug(seksjon)
	if (!section) {
		throw data({ message: `Fant ikke seksjon: ${seksjon}` }, { status: 404 })
	}

	const routine = await getRoutine(rutineId)
	if (!routine) {
		throw data({ message: `Fant ikke rutine: ${rutineId}` }, { status: 404 })
	}

	if (routine.sectionId !== section.id) {
		throw data({ message: "Rutinen tilhører ikke denne seksjonen" }, { status: 403 })
	}

	const [
		reviews,
		apps,
		missingLinkIds,
		followUpAppIds,
		activityStepIds,
		routineAuditLog,
		technologyAuditLog,
		controlAuditLog,
		persistenceAuditLog,
		gcAuditLog,
		orcAuditLog,
		screeningAuditLog,
		activityLinkAuditLog,
	] = await Promise.all([
		getReviewsForRoutine(rutineId),
		getAppsRequiringRoutine(rutineId, { routineData: routine }),
		getRoutineIdsMissingApplicationLink(section.id, [rutineId]),
		getRoutineFollowUpApplicationIds(rutineId),
		getActivityStepIdsForRoutine(rutineId),
		getAuditLogForEntity("routine", rutineId),
		getAuditLogForEntity("routine_technology_element", rutineId),
		getAuditLogForEntity("routine_control", rutineId),
		getAuditLogForEntity("routine_persistence_link", rutineId),
		getAuditLogForEntity("routine_group_classification_link", rutineId),
		getAuditLogForEntity("routine_oracle_role_criticality_link", rutineId),
		getAuditLogForEntity("routine_screening_question", rutineId),
		getAuditLogForEntity("routine_activity_link", rutineId),
	])
	// routine_checklist_step-rader skrives med sjekkpunktets egen ID som entityId
	// (samme kontrakt som createActivityStep()/updateActivityStep()/archiveActivityStep()),
	// ikke rutinens — må derfor slås opp via ALLE (også arkiverte) sjekkpunkt-IDer for
	// rutinen, ikke rutineId, ellers forsvinner historikk for arkiverte punkter fra loggen.
	const checklistAuditLog = await getAuditLogForEntities("routine_checklist_step", activityStepIds)
	// Lenke-audit (teknologi/kontroll/persistens/klassifisering/kritikalitet/screening/aktivitet)
	// skrives med entityId = rutinens egen ID, men entityType satt til barnetypen (se
	// writeLinkAudit/writeCopyLinkAudit i routines.server.ts) — derfor må hver strøm hentes
	// separat og flettes inn her, slik regelsett-ruten gjør for ruleset_routine/ruleset_control.
	const auditLog = [
		...routineAuditLog,
		...technologyAuditLog,
		...controlAuditLog,
		...persistenceAuditLog,
		...gcAuditLog,
		...orcAuditLog,
		...screeningAuditLog,
		...checklistAuditLog,
		...activityLinkAuditLog,
	].sort((a, b) => new Date(b.performedAt).getTime() - new Date(a.performedAt).getTime())

	const reviewerNames = await getUserNamesByNavIdents([
		...reviews.map((r) => r.createdBy),
		...(routine.approvedBy ? [routine.approvedBy] : []),
		...(routine.archivedBy ? [routine.archivedBy] : []),
		...(routine.priorityUpdatedBy ? [routine.priorityUpdatedBy] : []),
		...(routine.createdBy ? [routine.createdBy] : []),
		...auditLog.map((entry) => entry.performedBy),
	])
	const auditLogWithNames = auditLog.map((entry) => ({
		...entry,
		performedByName: reviewerNames.get(entry.performedBy.trim().toUpperCase()) ?? null,
	}))
	const reviewsWithNames = reviews.map((r) => ({
		...r,
		createdByName: reviewerNames.get(r.createdBy.trim().toUpperCase()) ?? null,
	}))
	const approvedByName = routine.approvedBy
		? (reviewerNames.get(routine.approvedBy.trim().toUpperCase()) ?? null)
		: null
	const archivedByName = routine.archivedBy
		? (reviewerNames.get(routine.archivedBy.trim().toUpperCase()) ?? null)
		: null
	const priorityUpdatedByName = routine.priorityUpdatedBy
		? (reviewerNames.get(routine.priorityUpdatedBy.trim().toUpperCase()) ?? null)
		: null

	// Fetch screening question text if linked
	let screeningQuestion: { id: string; questionText: string } | null = null
	if (routine.screeningQuestionId) {
		screeningQuestion = await getScreeningQuestion(routine.screeningQuestionId)
	}

	// Calculate deadline info for each app using getEffectiveLastReviewDate to respect deadlinePolicy
	// For section routines, fetch section-level review once (null applicationId, shared across all apps)
	const sectionLevelReviewDate =
		routine.isSectionRoutine === 1 ? await getEffectiveLastReviewDate(rutineId, null) : null

	const appsWithDeadlines = await Promise.all(
		apps.map(async (app) => {
			const lastReviewDate =
				routine.isSectionRoutine === 1 ? sectionLevelReviewDate : await getEffectiveLastReviewDate(rutineId, app.id)
			const deadline = calculateDeadline(
				lastReviewDate,
				routine.approvedAt ?? routine.createdAt,
				routine.frequency as RoutineFrequency | null,
			)
			const overdue = isOverdue(deadline)
			const needsFollowUp = routine.isSectionRoutine === 1 ? followUpAppIds.has(null) : followUpAppIds.has(app.id)

			return {
				id: app.id,
				name: app.name,
				lastReviewDate,
				deadline,
				overdue,
				needsFollowUp,
				neverReviewed: !lastReviewDate && routine.frequency !== null,
			}
		}),
	)

	const effectiveRole = routine.responsibleRole || routine.controls.find((c) => c.responsible)?.responsible || null
	const userCanApprove = user ? canApproveRoutine(user, effectiveRole, section.id) : false
	const userCanAdmin = user ? isAdmin(user) : false
	const userCanEdit = user ? hasAnySectionRole(user, section.id) : false
	const userCanChangePriority = user ? isAdmin(user) || canApproveRoutine(user, effectiveRole, section.id) : false

	// Fetch names for predecessor (source) and successor (replaced-by) for lineage display
	const lineageIds = [routine.sourceRoutineId, routine.replacedByRoutineId].filter(
		(id): id is string => id !== null && id !== undefined,
	)
	const lineageNames = await getRoutineNamesByIds(lineageIds)
	const predecessorInfo = routine.sourceRoutineId ? (lineageNames.get(routine.sourceRoutineId) ?? null) : null
	const successorInfo = routine.replacedByRoutineId ? (lineageNames.get(routine.replacedByRoutineId) ?? null) : null

	// Seksjoner brukeren kan kopiere DENNE rutinen inn i (utenom seksjonen den allerede ligger i,
	// som har sin egen "kopier for redigering"-knapp via `copyRoutine()`/intent "copy").
	const copyTargetSections = user
		? (await getSections()).filter((s) => s.id !== section.id && hasAnySectionRole(user, s.id))
		: []

	return data({
		section,
		routine,
		approvedByName,
		archivedByName,
		priorityUpdatedByName,
		reviews: reviewsWithNames,
		appsWithDeadlines,
		missingApplicationLink: missingLinkIds.has(rutineId),
		screeningQuestion,
		descriptionHtml: renderMarkdown(routine.description),
		userCanApprove,
		userCanAdmin,
		userCanEdit,
		userCanChangePriority,
		effectiveRole,
		predecessorInfo,
		successorInfo,
		auditLog: auditLogWithNames,
		copyTargetSections,
	})
}

export async function action({ request, params }: Route.ActionArgs) {
	const { seksjon, rutineId } = params
	if (!seksjon || !rutineId) throw data({ message: "Mangler parametere" }, { status: 400 })

	const authedUser = await requireAuthenticatedUser(request)

	const section = await getSectionBySlug(seksjon)
	if (!section) throw data({ message: `Fant ikke seksjon: ${seksjon}` }, { status: 404 })

	const routine = await getRoutine(rutineId)
	if (!routine) throw data({ message: `Fant ikke rutine: ${rutineId}` }, { status: 404 })

	if (routine.sectionId !== section.id) {
		throw data({ message: "Rutinen tilhører ikke denne seksjonen" }, { status: 403 })
	}

	const formData = await request.formData()
	const intent = formData.get("intent")

	// Arkiverte rutiner kan ikke godkjennes eller kopieres — reaktiver først.
	if (
		routine.archivedAt &&
		intent &&
		typeof intent === "string" &&
		["approve", "approve-replace", "approve-as-new", "copy", "copy-to-section"].includes(intent)
	) {
		throw data({ message: "Arkiverte rutiner kan ikke endres. Reaktiver rutinen først." }, { status: 403 })
	}

	if (intent === "approve" || intent === "approve-as-new") {
		const effectiveRole = routine.responsibleRole || routine.controls.find((c) => c.responsible)?.responsible || null
		if (!canApproveRoutine(authedUser, effectiveRole, section.id)) {
			throw data({ message: "Du har ikke riktig rolle til å godkjenne denne rutinen" }, { status: 403 })
		}
		await approveRoutine(rutineId, authedUser.navIdent)
		return redirect(`/seksjoner/${seksjon}/rutiner/${rutineId}`)
	}

	if (intent === "approve-replace") {
		const effectiveRole = routine.responsibleRole || routine.controls.find((c) => c.responsible)?.responsible || null
		if (!canApproveRoutine(authedUser, effectiveRole, section.id)) {
			throw data({ message: "Du har ikke riktig rolle til å godkjenne denne rutinen" }, { status: 403 })
		}

		const deadlinePolicy = formData.get("deadlinePolicy") as "reset" | "continue"
		if (!deadlinePolicy || !["reset", "continue"].includes(deadlinePolicy)) {
			throw data({ message: "Ugyldig fristpolicy" }, { status: 400 })
		}

		if (!routine.sourceRoutineId) {
			throw data({ message: "Rutinen har ikke et opphav å erstatte" }, { status: 400 })
		}

		await replaceRoutine(rutineId, routine.sourceRoutineId, deadlinePolicy, authedUser.navIdent)
		return redirect(`/seksjoner/${seksjon}/rutiner/${rutineId}`)
	}

	if (intent === "copy") {
		if (!hasAnySectionRole(authedUser, section.id)) {
			throw data({ message: "Du har ikke rettigheter til å kopiere rutiner i denne seksjonen" }, { status: 403 })
		}
		if (routine.status !== "approved") {
			throw data({ message: "Kun godkjente rutiner kan kopieres for endring" }, { status: 400 })
		}
		const copy = await copyRoutine(rutineId, authedUser.navIdent)
		if (!copy) throw data({ message: "Kunne ikke kopiere rutine" }, { status: 500 })
		return redirect(`/seksjoner/${seksjon}/rutiner/${copy.id}/rediger`)
	}

	if (intent === "copy-to-section") {
		const targetSectionId = formData.get("targetSectionId")
		if (typeof targetSectionId !== "string" || !targetSectionId.trim()) {
			throw data({ message: "Velg en seksjon å kopiere til." }, { status: 400 })
		}
		// Retten sjekkes mot MÅLseksjonen (der rutinen skal opprettes), ikke
		// seksjonen rutinen kopieres fra — lesing av andre seksjoners rutiner
		// er allerede åpent for alle innloggede brukere.
		requireAnySectionRole(authedUser, targetSectionId.trim())
		// Målseksjonen valideres FØR kopieringen for å unngå at kopien opprettes
		// mot en arkivert seksjon. Selve slug-en til redirect-URL-en hentes derimot
		// PÅ NYTT etter kopieringen (ikke gjenbrukt fra denne pre-sjekken), siden
		// en seksjon kan bli omdøpt (ny slug) i vinduet mellom validering og kopi.
		const targetSectionExists = (await getSections()).some((s) => s.id === targetSectionId.trim())
		if (!targetSectionExists) throw data({ message: "Fant ikke målseksjonen" }, { status: 404 })
		const copy = await copyRoutineToSection(rutineId, targetSectionId.trim(), authedUser.navIdent)
		if (!copy) throw data({ message: "Kunne ikke kopiere rutinen" }, { status: 500 })
		const targetSection = (await getSections({ includeArchived: true })).find((s) => s.id === targetSectionId.trim())
		if (!targetSection) throw data({ message: "Fant ikke målseksjonen etter kopiering" }, { status: 500 })
		return redirect(`/seksjoner/${targetSection.slug}/rutiner/${copy.id}/rediger`)
	}

	if (intent === "archive") {
		if (routine.archivedAt) {
			throw data({ message: "Rutinen er allerede arkivert." }, { status: 409 })
		}
		if (routine.status !== "approved") {
			throw data({ message: "Kun godkjente rutiner kan arkiveres." }, { status: 400 })
		}
		const effectiveRole = routine.responsibleRole || routine.controls.find((c) => c.responsible)?.responsible || null
		if (!isAdmin(authedUser) && !canApproveRoutine(authedUser, effectiveRole, section.id)) {
			throw data({ message: "Du har ikke rettigheter til å arkivere denne rutinen." }, { status: 403 })
		}
		await archiveRoutine(rutineId, authedUser.navIdent)
		return redirect(`/seksjoner/${seksjon}/rutiner/${rutineId}`)
	}

	if (intent === "update-priority") {
		const effectiveRole = routine.responsibleRole || routine.controls.find((c) => c.responsible)?.responsible || null
		if (!isAdmin(authedUser) && !canApproveRoutine(authedUser, effectiveRole, section.id)) {
			throw data({ message: "Du har ikke rettigheter til å endre prioritet på denne rutinen" }, { status: 403 })
		}
		if (routine.archivedAt) {
			throw data({ message: "Arkiverte rutiner kan ikke endres. Reaktiver rutinen først." }, { status: 403 })
		}
		const priorityStr = formData.get("priority") as string | null
		if (!priorityStr || !["1", "2", "3"].includes(priorityStr)) {
			throw data({ message: "Ugyldig prioritet" }, { status: 400 })
		}
		const priority = Number(priorityStr) as 1 | 2 | 3
		await updateRoutinePriority(rutineId, priority as 1 | 2 | 3, authedUser.navIdent)
		return data({ success: true })
	}

	throw data({ message: `Ukjent handling: ${intent}` }, { status: 400 })
}

export default function RutineDetaljer() {
	const {
		section,
		routine,
		approvedByName,
		archivedByName,
		priorityUpdatedByName,
		reviews,
		appsWithDeadlines,
		missingApplicationLink,
		descriptionHtml,
		userCanApprove,
		userCanAdmin,
		userCanEdit,
		userCanChangePriority,
		effectiveRole,
		predecessorInfo,
		successorInfo,
		auditLog,
		copyTargetSections,
	} = useLoaderData<typeof loader>()
	const fetcher = useFetcher()
	const archiveFetcher = useFetcher()
	const navigation = useNavigation()
	const archiveModalRef = useRef<HTMLDialogElement>(null)
	const approveModalRef = useRef<HTMLDialogElement>(null)
	const [copyToSectionOpen, setCopyToSectionOpen] = useState(false)
	const [copyTargetSectionId, setCopyTargetSectionId] = useState("")
	const userCanArchive = !routine.archivedAt && routine.status === "approved" && (userCanAdmin || userCanApprove)

	return (
		<VStack gap="space-12">
			<VStack gap="space-2">
				<Detail>
					<Link to="..">{section.name} / Rutiner</Link>
				</Detail>
				<HStack gap="space-4" align="center" justify="space-between">
					<HStack gap="space-4" align="center">
						<Heading size="xlarge" level="2">
							{routine.name}
						</Heading>
						{routine.status === "draft" && (
							<Tag variant="warning" size="small">
								Kladd
							</Tag>
						)}
						{routine.status === "ready" && (
							<Tag variant="info" size="small">
								Ferdig
							</Tag>
						)}
						{routine.status === "approved" && (
							<Tag variant="success" size="small">
								Godkjent
							</Tag>
						)}
						{routine.archivedAt ? (
							<Tag variant="neutral" size="small">
								Arkivert
							</Tag>
						) : (
							routine.status === "archived" && (
								<Tag variant="neutral" size="small">
									Arkivert
								</Tag>
							)
						)}
						{routine.isSectionRoutine === 1 && (
							<Tag variant="alt1" size="small">
								Seksjonsrutine
							</Tag>
						)}
					</HStack>
					<HStack gap="space-2" wrap>
						{!routine.replacedByRoutineId && (routine.status !== "approved" || routine.archivedAt) && (
							<Button as={Link} to="./rediger" variant="secondary" size="small">
								Rediger
							</Button>
						)}
						{!routine.archivedAt && userCanEdit && (
							<Button as={Link} to="./forhåndsvisning" variant="secondary" size="small">
								Forhåndsvisning av gjennomgang
							</Button>
						)}
						{!routine.replacedByRoutineId && !routine.archivedAt && routine.status === "approved" && userCanEdit && (
							<fetcher.Form method="post">
								<input type="hidden" name="intent" value="copy" />
								<Button type="submit" variant="secondary" size="small" loading={fetcher.state !== "idle"}>
									Kopier for endring
								</Button>
							</fetcher.Form>
						)}
						{!routine.archivedAt &&
							routine.status !== "archived" &&
							routine.status !== "deleted" &&
							copyTargetSections.length > 0 && (
								<Button variant="secondary" size="small" onClick={() => setCopyToSectionOpen(true)}>
									Kopier til seksjon
								</Button>
							)}
						{!routine.archivedAt &&
							routine.status === "ready" &&
							userCanApprove &&
							(routine.sourceRoutineId ? (
								<Button
									type="button"
									variant="primary"
									size="small"
									onClick={() => approveModalRef.current?.showModal()}
								>
									Godkjenn
								</Button>
							) : (
								<fetcher.Form method="post">
									<input type="hidden" name="intent" value="approve" />
									<Button type="submit" variant="primary" size="small" loading={fetcher.state !== "idle"}>
										Godkjenn
									</Button>
								</fetcher.Form>
							))}
						{userCanArchive && (
							<Button variant="tertiary" size="small" onClick={() => archiveModalRef.current?.showModal()}>
								Arkiver
							</Button>
						)}
						<Button
							as="a"
							href={`/api/rutiner/${routine.id}/pdf?download=true`}
							variant="tertiary"
							size="small"
							icon={<DownloadIcon aria-hidden />}
						>
							Last ned som PDF
						</Button>
					</HStack>
				</HStack>
				{routine.archivedAt && (
					<LocalAlert status="warning">
						<LocalAlert.Header>
							<LocalAlert.Title as="h3">Rutinen er arkivert</LocalAlert.Title>
						</LocalAlert.Header>
						<LocalAlert.Content>
							<BodyShort size="small">
								Arkivert {new Date(routine.archivedAt).toLocaleString("nb-NO")}
								{routine.archivedBy ? (
									<>
										{" "}
										av <UserDisplayName navIdent={routine.archivedBy} name={archivedByName} />
									</>
								) : (
									""
								)}
								. Godkjenning, kopiering og nye gjennomganger er
								{routine.replacedByRoutineId
									? " deaktivert — rutinen er erstattet og kan ikke reaktiveres."
									: " deaktivert. Bruk «Rediger» for å reaktivere."}
							</BodyShort>
						</LocalAlert.Content>
					</LocalAlert>
				)}
				{routine.replacedByRoutineId && successorInfo && (
					<LocalAlert status="announcement">
						<LocalAlert.Header>
							<LocalAlert.Title as="h3">Rutinen er erstattet</LocalAlert.Title>
						</LocalAlert.Header>
						<LocalAlert.Content>
							<BodyShort size="small">
								Denne rutinen er erstattet av{" "}
								<Link to={`/seksjoner/${section.slug}/rutiner/${routine.replacedByRoutineId}`}>
									{successorInfo.name}
								</Link>
								. Gå til den nye rutinen for gjennomganger og oppdatert innhold.
							</BodyShort>
						</LocalAlert.Content>
					</LocalAlert>
				)}
				{routine.status === "ready" && !userCanApprove && (
					<BodyShort size="small" textColor="subtle">
						Godkjenning krever rollen{" "}
						{effectiveRole ? (
							<>
								<strong>{effectiveRole}</strong> for seksjonen «{section.name}»
							</>
						) : (
							<>
								<strong>Admin</strong> (ingen ansvarlig rolle er satt)
							</>
						)}
						. Roller tildeles av administrator.
					</BodyShort>
				)}
			</VStack>

			{/* Info section */}
			<VStack gap="space-6">
				{routine.isSectionRoutine === 1 && (
					<VStack gap="space-2">
						<Label size="small">Eier / Utførende rolle</Label>
						<BodyShort>{routine.sectionRoutineOwnerRole ?? "Ikke satt"}</BodyShort>
						<BodyShort size="small" textColor="subtle">
							Denne rutinen gjennomgås på seksjonsnivå og gjelder alle applikasjoner i seksjonen.
						</BodyShort>
					</VStack>
				)}
				{descriptionHtml && (
					<VStack gap="space-2">
						<Label size="small">Beskrivelse</Label>
						{/* biome-ignore lint/security/noDangerouslySetInnerHtml: server-sanitized markdown */}
						<div className="markdown-content" dangerouslySetInnerHTML={{ __html: descriptionHtml }} />
					</VStack>
				)}
			</VStack>

			{/* Konfigurasjon */}
			<VStack gap="space-4">
				<Heading size="small" level="3">
					Konfigurasjon
				</Heading>

				<VStack gap="space-4">
					<VStack gap="space-2">
						<Label size="small">Frekvens</Label>
						<HStack gap="space-2" align="center">
							<FrequencyDisplay frequency={routine.frequency} eventFrequency={routine.eventFrequency} />
						</HStack>
					</VStack>

					<VStack gap="space-2">
						<Label size="small">Prioritet</Label>
						{!routine.archivedAt && userCanChangePriority ? (
							<HStack gap="space-2" align="center">
								<PrioritySelect
									value={
										fetcher.formData?.get("intent") === "update-priority"
											? (Number(fetcher.formData.get("priority")) as 1 | 2 | 3)
											: routine.priority
									}
									size="small"
									hideLabel
									onChange={(priority) => {
										const formData = new FormData()
										formData.append("intent", "update-priority")
										formData.append("priority", priority.toString())
										fetcher.submit(formData, { method: "post" })
									}}
								/>
								{fetcher.state !== "idle" && fetcher.formData?.get("intent") === "update-priority" && (
									<BodyShort size="small" textColor="subtle">
										Lagrer...
									</BodyShort>
								)}
							</HStack>
						) : (
							<PriorityTag priority={routine.priority} size="small" />
						)}
						{routine.priorityUpdatedAt && (
							<BodyShort size="small" textColor="subtle">
								Oppdatert {formatDateTime(routine.priorityUpdatedAt)}
								{routine.priorityUpdatedBy ? (
									<>
										{" av "}
										<UserDisplayName navIdent={routine.priorityUpdatedBy} name={priorityUpdatedByName} />
									</>
								) : (
									""
								)}
							</BodyShort>
						)}
					</VStack>

					{(() => {
						const effectiveRole = routine.responsibleRole || routine.controls.find((c) => c.responsible)?.responsible
						if (!effectiveRole) return null
						const isInherited = !routine.responsibleRole
						return (
							<VStack gap="space-2">
								<Label size="small">Ansvarlig rolle</Label>
								<HStack gap="space-2" align="center">
									<Tag variant="alt1" size="small">
										{effectiveRole}
									</Tag>
									{isInherited && (
										<BodyShort size="small" textColor="subtle">
											(arvet fra krav)
										</BodyShort>
									)}
								</HStack>
							</VStack>
						)
					})()}

					{(routine.appliesToAllInSection === 1 || routine.isSectionRoutine === 1) && (
						<VStack gap="space-2">
							<Label size="small">Scope</Label>
							<HStack gap="space-2" wrap>
								{routine.isSectionRoutine === 1 && (
									<Tag variant="alt1" size="small">
										Seksjonsrutine
									</Tag>
								)}
								{routine.appliesToAllInSection === 1 && (
									<Tag variant="alt1" size="small">
										Gjelder alle applikasjoner i seksjonen
									</Tag>
								)}
							</HStack>
						</VStack>
					)}

					{routine.technologyElements.length > 0 && (
						<VStack gap="space-2">
							<Label size="small">Teknologielementer</Label>
							<HStack gap="space-2" wrap>
								{routine.technologyElements.map((te) => (
									<Tag key={te.id} variant="neutral" size="small">
										{te.name}
									</Tag>
								))}
							</HStack>
						</VStack>
					)}

					{routine.controls.length > 0 && (
						<VStack gap="space-2">
							<Label size="small">Tilknyttede krav</Label>
							<HStack gap="space-2" wrap>
								{routine.controls.map((ctrl) => (
									<Tag key={ctrl.id} variant="info" size="small">
										<Link to={`/kontrollrammeverk/${ctrl.domainSlug}/${ctrl.controlId}`}>
											{ctrl.controlId} – {ctrl.name}
										</Link>
									</Tag>
								))}
							</HStack>
						</VStack>
					)}

					{routine.persistenceLinks.length > 0 && (
						<VStack gap="space-2">
							<Label size="small">Database og klassifisering</Label>
							{routine.persistenceLinks.map((pl) => (
								<HStack key={pl.id} gap="space-2" wrap>
									{pl.persistenceType && (
										<Tag variant="info" size="small">
											{persistenceTypeLabels[pl.persistenceType as PersistenceType] ?? pl.persistenceType}
										</Tag>
									)}
									{pl.dataClassification && (
										<Tag variant="warning" size="small">
											{dataClassificationLabels[pl.dataClassification as DataClassification] ?? pl.dataClassification}
										</Tag>
									)}
								</HStack>
							))}
						</VStack>
					)}

					{routine.oracleRoleCriticalities?.length > 0 && (
						<VStack gap="space-2">
							<Label size="small">Kritikalitet for Oracle-roller</Label>
							<HStack gap="space-2" wrap>
								{routine.oracleRoleCriticalities.map((orc) => (
									<Tag key={orc.criticality} variant="neutral" size="small">
										{groupCriticalityLabels[orc.criticality as GroupCriticality] ?? orc.criticality}
									</Tag>
								))}
							</HStack>
						</VStack>
					)}

					{routine.groupClassifications.length > 0 && (
						<VStack gap="space-2">
							<Label size="small">Tilgangsklassifisering for Entra ID-grupper</Label>
							<HStack gap="space-2" wrap>
								{routine.groupClassifications.map((gc) => (
									<Tag key={gc.id} variant="info" size="small">
										{groupAccessClassificationLabels[gc.classification as GroupAccessClassification] ??
											gc.classification}
									</Tag>
								))}
							</HStack>
						</VStack>
					)}

					{[...new Set(routine.activityTypes)].length > 0 && (
						<VStack gap="space-2">
							<Label size="small">Vedlikeholdsaktiviteter</Label>
							<HStack gap="space-2" wrap>
								{[...new Set(routine.activityTypes)].map((type) => (
									<Tag key={type} variant="neutral" size="small">
										{activityTypeLabels[type] ?? type}
									</Tag>
								))}
							</HStack>
						</VStack>
					)}

					{routine.activityItems.filter((i) => i.type === "manual_activity").length > 0 && (
						<VStack gap="space-4">
							<Label size="small">Manuelle aktiviteter</Label>
							<VStack gap="space-4">
								{routine.activityItems
									.filter((i) => i.type === "manual_activity")
									.map((item, idx) => (
										<VStack key={item.id} gap="space-2">
											<Label size="small">{item.stepTitle ?? `Manuell aktivitet ${idx + 1}`}</Label>
											{item.stepDescription && (
												<BodyShort size="small" textColor="subtle">
													{item.stepDescription}
												</BodyShort>
											)}
											{item.stepComponents && item.stepComponents.length > 0 ? (
												<HStack gap="space-2" wrap>
													{item.stepComponents.map((c) => (
														<Tag key={c.type} variant="neutral" size="small">
															{stepComponentLabels[c.type] ?? c.type}
														</Tag>
													))}
												</HStack>
											) : (
												<BodyShort size="small" textColor="subtle">
													Ingen komponenter konfigurert
												</BodyShort>
											)}
										</VStack>
									))}
							</VStack>
						</VStack>
					)}
				</VStack>
			</VStack>

			{/* Approval info */}
			{routine.status === "approved" && routine.approvedBy && (
				<VStack gap="space-2">
					<Label size="small">Godkjenning</Label>
					<BodyShort size="small">
						Godkjent av <UserDisplayName navIdent={routine.approvedBy} name={approvedByName} />
						{routine.approvedAt && <> den {formatDateTime(routine.approvedAt)}</>}
					</BodyShort>
				</VStack>
			)}

			{/* Source routine link */}
			{routine.sourceRoutineId && (
				<VStack gap="space-2">
					<Label size="small">Opphav</Label>
					<BodyShort size="small">
						<Link to={`/seksjoner/${section.slug}/rutiner/${routine.sourceRoutineId}`}>
							{predecessorInfo?.name ?? "Vis opprinnelig rutine"}
						</Link>
					</BodyShort>
				</VStack>
			)}

			{/* Replaced-by link */}
			{routine.replacedByRoutineId && (
				<VStack gap="space-2">
					<Label size="small">Erstattet av</Label>
					<BodyShort size="small">
						<Link to={`/seksjoner/${section.slug}/rutiner/${routine.replacedByRoutineId}`}>
							{successorInfo?.name ?? "Vis erstattende rutine"}
						</Link>
					</BodyShort>
				</VStack>
			)}

			{/* Apps requiring this routine */}
			<VStack gap="space-4">
				<Heading size="medium" level="3">
					Applikasjoner som krever denne rutinen
				</Heading>
				{missingApplicationLink && (
					<LocalAlert status="warning">
						<LocalAlert.Header>
							<LocalAlert.Title as="h4">Ingen kobling til applikasjoner er satt opp</LocalAlert.Title>
						</LocalAlert.Header>
						<LocalAlert.Content>
							<VStack gap="space-12">
								<BodyShort>Velg en kobling som passer for applikasjonene rutinen skal gjelde for.</BodyShort>
								<ReadMore header="Slik kobler du rutinen til applikasjoner">
									<ul>
										<li>
											<strong>Alle applikasjoner i seksjonen:</strong> Velg «Gjelder alle applikasjoner i seksjonen» når
											du redigerer rutinen.
										</li>
										<li>
											<strong>Regelsett:</strong> Legg til rutinen under «Tilknyttede rutiner» i et utkast til
											regelsett. Regelsettet må aktiveres og brukes i screening for at koblingen skal gjelde.
										</li>
										<li>
											<strong>Screeningsvar:</strong> Koble rutinen til et bestemt svar på et screeningspørsmål.
										</li>
										<li>
											<strong>Valg av rutine i screening:</strong> Sett opp et svaralternativ der rutinen kan velges
											eller er forhåndsvalgt.
										</li>
										<li>
											<strong>Database og dataklassifisering:</strong> Velg databasetype og/eller dataklassifisering når
											du redigerer rutinen.
										</li>
										<li>
											<strong>Entra ID-grupper:</strong> Velg tilgangsklassifisering for Entra ID-grupper når du
											redigerer rutinen.
										</li>
										<li>
											<strong>Oracle-roller:</strong> Velg kritikalitet for Oracle-roller når du redigerer rutinen.
										</li>
									</ul>
									<BodyShort>
										Valgte teknologielementer begrenser hvilke applikasjoner som omfattes, men kobler ikke rutinen til
										applikasjoner på egen hånd.
									</BodyShort>
								</ReadMore>
								{userCanEdit && routine.status !== "approved" && (
									<Link to={`/seksjoner/${section.slug}/rutiner/${routine.id}/rediger`}>Rediger rutine</Link>
								)}
								{userCanEdit && routine.status === "approved" && (
									<BodyShort>Bruk «Kopier for endring» hvis du må endre en godkjent rutine.</BodyShort>
								)}
								{userCanEdit && (
									<VStack gap="space-4">
										<Link to={`/seksjoner/${section.slug}/screening`}>Åpne seksjonens screeningspørsmål</Link>
										<Link to={`/seksjoner/${section.slug}/regelsett`}>Åpne seksjonens regelsett</Link>
									</VStack>
								)}
								{userCanAdmin ? (
									<Link to="/admin/screening">Åpne globale screeningspørsmål</Link>
								) : (
									<BodyShort>
										Kontakt en administrator for å endre globale screeningspørsmål.
										{!userCanEdit && " Kontakt en seksjonsansvarlig for å legge til rutinen i et regelsett."}
										{!userCanEdit && " Kontakt en seksjonsansvarlig for å endre seksjonens screeningspørsmål."}
										{!userCanEdit && " Kontakt en seksjonsansvarlig for å redigere rutinen."}
									</BodyShort>
								)}
							</VStack>
						</LocalAlert.Content>
					</LocalAlert>
				)}
				{appsWithDeadlines.length === 0 ? (
					!missingApplicationLink && (
						<Box padding="space-6" borderRadius="8" background="sunken">
							<BodyShort>Ingen applikasjoner krever denne rutinen.</BodyShort>
						</Box>
					)
				) : (
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.HeaderCell>Applikasjon</Table.HeaderCell>
								<Table.HeaderCell>Siste gjennomgang</Table.HeaderCell>
								<Table.HeaderCell>Frist</Table.HeaderCell>
								<Table.HeaderCell>Status</Table.HeaderCell>
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{appsWithDeadlines.map((app) => (
								<Table.Row key={app.id}>
									<Table.DataCell>
										<Link to={`/applikasjoner/${app.id}/detaljer`}>{app.name}</Link>
									</Table.DataCell>
									<Table.DataCell>{formatDate(app.lastReviewDate)}</Table.DataCell>
									<Table.DataCell>{app.deadline ? formatDate(app.deadline) : "Ingen frist"}</Table.DataCell>
									<Table.DataCell>
										<HStack gap="space-2" align="center" wrap>
											{!routine.frequency ? (
												<Tag variant="info" size="small">
													{routine.eventFrequency ?? "Ved behov"}
												</Tag>
											) : app.neverReviewed ? (
												<Tag variant="warning" size="small">
													Ikke gjennomført
												</Tag>
											) : app.overdue ? (
												<Tag variant="error" size="small">
													Over frist
												</Tag>
											) : (
												<Tag variant="success" size="small">
													OK
												</Tag>
											)}
											{app.needsFollowUp && (
												<Tag variant="warning" size="small">
													Må følges opp
												</Tag>
											)}
										</HStack>
									</Table.DataCell>
								</Table.Row>
							))}
						</Table.Body>
					</Table>
				)}
			</VStack>

			{/* Review history */}
			<VStack gap="space-4">
				<Heading size="medium" level="3">
					Gjennomganger
				</Heading>
				{reviews.length === 0 ? (
					<Box padding="space-6" borderRadius="8" background="sunken">
						<BodyShort>Ingen gjennomganger er registrert ennå.</BodyShort>
					</Box>
				) : (
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.HeaderCell>Dato</Table.HeaderCell>
								<Table.HeaderCell>Applikasjon</Table.HeaderCell>
								<Table.HeaderCell>Tittel</Table.HeaderCell>
								<Table.HeaderCell>Status</Table.HeaderCell>
								<Table.HeaderCell>Opprettet av</Table.HeaderCell>
								<Table.HeaderCell>Deltakere</Table.HeaderCell>
								<Table.HeaderCell>Vedlegg</Table.HeaderCell>
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{reviews.map((review) => {
								const confirmedCount = review.participants.filter((p) => p.confirmedAt).length
								return (
									<Table.Row key={review.id}>
										<Table.DataCell>{formatDateTime(review.reviewedAt)}</Table.DataCell>
										<Table.DataCell>
											{review.applicationId ? (
												<Link to={`/applikasjoner/${review.applicationId}/detaljer`}>
													{review.applicationName ?? "Ukjent"}
												</Link>
											) : (
												"—"
											)}
										</Table.DataCell>
										<Table.DataCell>
											<Link to={`./gjennomgang/${review.id}`}>{review.title}</Link>
										</Table.DataCell>
										<Table.DataCell>
											{review.status === "completed" && (
												<Tag variant="success" size="xsmall">
													Fullført
												</Tag>
											)}
											{review.status === "needs_follow_up" && (
												<Tag variant="warning" size="xsmall">
													Må følges opp
												</Tag>
											)}
											{review.status === "draft" && (
												<Tag variant="warning" size="xsmall">
													Utkast
												</Tag>
											)}
											{review.status === "discarded" && (
												<Tag variant="neutral" size="xsmall">
													Forkastet
												</Tag>
											)}
										</Table.DataCell>
										<Table.DataCell>
											<UserDisplayName navIdent={review.createdBy} name={review.createdByName} />
										</Table.DataCell>
										<Table.DataCell>
											{review.participants.length > 0
												? `${confirmedCount}/${review.participants.length} bekreftet`
												: "—"}
										</Table.DataCell>
										<Table.DataCell>{review.attachments.length}</Table.DataCell>
									</Table.Row>
								)
							})}
						</Table.Body>
					</Table>
				)}
			</VStack>

			{auditLog.length > 0 && (
				<VStack gap="space-4">
					<Heading size="medium" level="3">
						Endringslogg
					</Heading>
					{/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions need keyboard access per WCAG 2.1 */}
					<section className="table-scroll" tabIndex={0} aria-label="Endringslogg for rutinen">
						<Table size="small">
							<caption className="navds-sr-only">Endringslogg for rutinen</caption>
							<Table.Header>
								<Table.Row>
									<Table.HeaderCell scope="col">Tidspunkt</Table.HeaderCell>
									<Table.HeaderCell scope="col">Handling</Table.HeaderCell>
									<Table.HeaderCell scope="col">Detaljer</Table.HeaderCell>
									<Table.HeaderCell scope="col">Utført av</Table.HeaderCell>
								</Table.Row>
							</Table.Header>
							<Table.Body>
								{auditLog.map((entry) => (
									<Table.Row key={entry.id}>
										<Table.DataCell>{formatDateTime(entry.performedAt)}</Table.DataCell>
										<Table.DataCell>
											<Tag variant={entry.action === "routine_archived" ? "warning" : "info"} size="xsmall">
												{auditActionLabels[entry.action] ?? entry.action}
											</Tag>
										</Table.DataCell>
										<Table.DataCell>
											{entry.previousValue != null && entry.newValue != null
												? `«${entry.previousValue}» → «${entry.newValue}»`
												: entry.newValue != null
													? `«${entry.newValue}»`
													: entry.previousValue != null
														? `«${entry.previousValue}»`
														: "–"}
										</Table.DataCell>
										<Table.DataCell>
											<UserDisplayName navIdent={entry.performedBy} name={entry.performedByName} />
										</Table.DataCell>
									</Table.Row>
								))}
							</Table.Body>
						</Table>
					</section>
				</VStack>
			)}

			{routine.sourceRoutineId && (
				<ApproveReplaceModal
					key={routine.id}
					modalRef={approveModalRef}
					routineName={routine.name}
					hasSource={!!routine.sourceRoutineId}
				/>
			)}

			<Modal ref={archiveModalRef} header={{ heading: "Arkiver rutine" }}>
				<Modal.Body>
					<BodyShort>
						Er du sikker på at du vil arkivere rutinen «{routine.name}»? Rutinen vil bli skjult fra oversikter, men all
						konfigurasjon, gjennomganger og audit-logg bevares. Du kan reaktivere rutinen senere.
					</BodyShort>
				</Modal.Body>
				<Modal.Footer>
					<archiveFetcher.Form method="post" onSubmit={() => archiveModalRef.current?.close()}>
						<input type="hidden" name="intent" value="archive" />
						<Button type="submit" variant="danger" loading={archiveFetcher.state !== "idle"}>
							Arkiver
						</Button>
					</archiveFetcher.Form>
					<Button variant="secondary" onClick={() => archiveModalRef.current?.close()}>
						Avbryt
					</Button>
				</Modal.Footer>
			</Modal>
			<Dialog open={copyToSectionOpen} onOpenChange={setCopyToSectionOpen}>
				<Dialog.Popup>
					<Dialog.Header>
						<Dialog.Title>Kopier til seksjon</Dialog.Title>
					</Dialog.Header>
					<Dialog.Body>
						<Form id="copy-to-section-form" method="post">
							<input type="hidden" name="intent" value="copy-to-section" />
							<VStack gap="space-4">
								{routine.status !== "approved" && (
									<LocalAlert status="warning">
										<LocalAlert.Header>
											<LocalAlert.Title as="h3">Rutinen er ikke godkjent</LocalAlert.Title>
										</LocalAlert.Header>
										<LocalAlert.Content>
											<BodyShort size="small">
												Rutinen har status «{routine.status}» og er ikke ferdig kvalitetssikret. Vurder om innholdet er
												ferdig og godt nok før den kopieres til en annen seksjon.
											</BodyShort>
										</LocalAlert.Content>
									</LocalAlert>
								)}
								<Select
									label="Velg seksjon"
									name="targetSectionId"
									value={copyTargetSectionId}
									onChange={(e) => setCopyTargetSectionId(e.target.value)}
								>
									<option value="">Velg seksjon</option>
									{copyTargetSections.map((s) => (
										<option key={s.id} value={s.id}>
											{s.name}
										</option>
									))}
								</Select>
							</VStack>
						</Form>
					</Dialog.Body>
					<Dialog.Footer>
						<Button
							type="submit"
							form="copy-to-section-form"
							variant="primary"
							disabled={!copyTargetSectionId}
							loading={navigation.state !== "idle" && navigation.formData?.get("intent") === "copy-to-section"}
						>
							Kopier til seksjon
						</Button>
						<Dialog.CloseTrigger>
							<Button variant="secondary">Avbryt</Button>
						</Dialog.CloseTrigger>
					</Dialog.Footer>
				</Dialog.Popup>
			</Dialog>
		</VStack>
	)
}

export { RouteErrorBoundary as ErrorBoundary }
