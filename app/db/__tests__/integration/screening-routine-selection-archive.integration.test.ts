/**
 * Integration tests that verify archived screening_routine_selections are excluded
 * from the two query paths that were missing the archivedAt IS NULL filter:
 *
 * 1. getAppsRequiringRoutine – Path 5 (explicit per-app screening selections)
 * 2. getRoutineDeadlinesForAppByScreeningSelection
 *
 * Also verifies that getRoutineDeadlinesWithControls attaches screeningSelectionQuestion
 * for routines matched via screening_selection.
 */
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { getTestDb, getTestPool, setupTestDatabase, teardownTestDatabase } from "./setup"

vi.mock("~/db/connection.server", () => ({
	get db() {
		return getTestDb()
	},
	get pool() {
		return getTestPool()
	},
}))

// Keep the background compliance sync from racing with cleanup between tests.
vi.mock("~/db/queries/application-controls.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/db/queries/application-controls.server")>()
	return { ...actual, triggerSyncForSection: vi.fn() }
})

// Import AFTER mocking
const { getAppsRequiringRoutine, getRoutineDeadlinesForAppByScreeningSelection, createRoutine } = await import(
	"~/db/queries/routines.server"
)
const { saveRoutineSelection } = await import("~/db/queries/screening.server")
const { getRoutineDeadlinesWithControls } = await import("~/db/queries/routine-deadlines.server")

// ─── Helpers ─────────────────────────────────────────────────────────────────

function uid() {
	return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

async function createApp(name: string) {
	const db = getTestDb()
	const r = await db.execute(
		sql`INSERT INTO monitored_applications (name, created_by, updated_by) VALUES (${name}, 'Z990001', 'Z990001') RETURNING id`,
	)
	return (r.rows[0] as { id: string }).id
}

/** Makes an app an effective member of a section via a dev team, matching how
 * getAppIdsInSection/getEffectiveAppIdsInSection determine section membership. */
async function assignAppToSection(appId: string, sectionId: string) {
	const db = getTestDb()
	const slug = `team-${uid()}`
	const teamR = await db.execute(
		sql`INSERT INTO dev_teams (name, slug, section_id, created_by, updated_by) VALUES (${slug}, ${slug}, ${sectionId}, 'Z990001', 'Z990001') RETURNING id`,
	)
	const teamId = (teamR.rows[0] as { id: string }).id
	await db.execute(
		sql`INSERT INTO application_team_mappings (application_id, dev_team_id, created_by) VALUES (${appId}, ${teamId}, 'Z990001')`,
	)
}

async function createSection(name: string) {
	const db = getTestDb()
	const slug = `sek-${uid()}`
	const r = await db.execute(
		sql`INSERT INTO sections (name, slug, created_by, updated_by) VALUES (${name}, ${slug}, 'Z990001', 'Z990001') RETURNING id`,
	)
	return (r.rows[0] as { id: string }).id
}

async function createControl(controlId: string) {
	const db = getTestDb()
	const r = await db.execute(
		sql`INSERT INTO framework_controls (control_id, requirement) VALUES (${controlId}, 'krav') RETURNING id`,
	)
	return (r.rows[0] as { id: string }).id
}

async function createQuestion(text: string, sectionId?: string) {
	const db = getTestDb()
	const r = sectionId
		? await db.execute(
				sql`INSERT INTO screening_questions (section_id, question_text, created_by, updated_by) VALUES (${sectionId}, ${text}, 'Z990001', 'Z990001') RETURNING id`,
			)
		: await db.execute(
				sql`INSERT INTO screening_questions (question_text, created_by, updated_by) VALUES (${text}, 'Z990001', 'Z990001') RETURNING id`,
			)
	const questionId = (r.rows[0] as { id: string }).id
	// Create a "Ja" choice
	const cr = await db.execute(
		sql`INSERT INTO screening_question_choices (question_id, label) VALUES (${questionId}, 'Ja') RETURNING id`,
	)
	const choiceId = (cr.rows[0] as { id: string }).id
	return { questionId, choiceId }
}

async function createChoiceEffect(choiceId: string, controlId: string) {
	const db = getTestDb()
	const r = await db.execute(
		sql`INSERT INTO screening_choice_effects (choice_id, control_id, effect) VALUES (${choiceId}, ${controlId}, 'select_routine') RETURNING id`,
	)
	return (r.rows[0] as { id: string }).id
}

async function setRoutineApproved(routineId: string) {
	const db = getTestDb()
	await db.execute(sql`UPDATE routines SET status = 'approved' WHERE id = ${routineId}`)
}

/** Inserts a screening_routine_selection row directly via SQL, bypassing saveRoutineSelection's
 * section-scoping guard — used to simulate legacy cross-section data written before that guard
 * existed. */
async function insertRawRoutineSelection(applicationId: string, choiceEffectId: string, routineId: string) {
	const db = getTestDb()
	await db.execute(
		sql`INSERT INTO screening_routine_selections (application_id, choice_effect_id, routine_id, selected_by, selected_at) VALUES (${applicationId}, ${choiceEffectId}, ${routineId}, 'Z990001', NOW())`,
	)
}

async function archiveSelection(applicationId: string, choiceEffectId: string) {
	const db = getTestDb()
	await db.execute(
		sql`UPDATE screening_routine_selections SET archived_at = NOW(), archived_by = 'Z990001' WHERE application_id = ${applicationId} AND choice_effect_id = ${choiceEffectId} AND archived_at IS NULL`,
	)
}

// ─── Test suite ──────────────────────────────────────────────────────────────

describe("archived screening_routine_selections are excluded", () => {
	beforeAll(async () => {
		await setupTestDatabase()
	}, 120_000)

	afterAll(async () => {
		await teardownTestDatabase()
	})

	beforeEach(async () => {
		const db = getTestDb()
		await db.execute(/* sql */ `
			DELETE FROM screening_routine_selections;
			DELETE FROM screening_choice_effects;
			DELETE FROM screening_question_choices;
			DELETE FROM screening_question_technology_elements;
			DELETE FROM routine_screening_questions;
			DELETE FROM screening_questions;
			DELETE FROM routine_controls;
			DELETE FROM routine_technology_elements;
			DELETE FROM routine_group_classification_links;
			DELETE FROM routine_oracle_role_criticality_links;
			DELETE FROM routine_persistence_links;
			DELETE FROM routines;
			DELETE FROM framework_controls;
			DELETE FROM application_team_mappings;
			DELETE FROM dev_teams;
			DELETE FROM monitored_applications;
			DELETE FROM sections;
			DELETE FROM audit_log;
		`)
	})

	describe("getAppsRequiringRoutine – Path 5", () => {
		it("includes app when it has an active screening selection for the routine", async () => {
			const sectionId = await createSection("Seksjon Glad Fjord")
			const appId = await createApp("Rask Elv")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-ARCH-SEL.01-${uid()}`)
			const { choiceId } = await createQuestion("Brukes sensitiv lagring?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Stille Vann",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")

			const apps = await getAppsRequiringRoutine(routine.id)
			expect(apps.map((a) => a.id)).toContain(appId)
		})

		it("excludes app when its screening selection for the routine is archived", async () => {
			const sectionId = await createSection("Seksjon Sterk Berg")
			const appId = await createApp("Mild Skog")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-ARCH-SEL.02-${uid()}`)
			const { choiceId } = await createQuestion("Behandles personopplysninger?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Klar Himmel",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")
			await archiveSelection(appId, choiceEffectId)

			const apps = await getAppsRequiringRoutine(routine.id)
			expect(apps.map((a) => a.id)).not.toContain(appId)
		})

		it("includes app when it re-selects a routine after a previous selection was archived", async () => {
			const sectionId = await createSection("Seksjon Dyp Dal")
			const appId = await createApp("Høy Fjell")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-ARCH-SEL.03-${uid()}`)
			const { choiceId } = await createQuestion("Har ekstern tilgang?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Lys Morgen",
				description: "Testrutine",
				frequency: "annually",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			// First selection → archive → re-select
			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")
			// saveRoutineSelection archives the old and inserts a new one:
			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990002")

			const apps = await getAppsRequiringRoutine(routine.id)
			expect(apps.map((a) => a.id)).toContain(appId)
		})

		it("excludes app from another section, even with an active screening selection for the routine", async () => {
			const sectionId = await createSection("Seksjon Klar Fjord")
			const otherSectionId = await createSection("Seksjon Annen Dal")
			const appId = await createApp("Fjern Topp")
			await assignAppToSection(appId, otherSectionId)
			const controlId = await createControl(`K-ARCH-SEL.04-${uid()}`)
			const { choiceId } = await createQuestion("Cross-seksjon spørsmål?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Fjern Seksjon",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			await insertRawRoutineSelection(appId, choiceEffectId, routine.id)

			const apps = await getAppsRequiringRoutine(routine.id)
			expect(apps.map((a) => a.id)).not.toContain(appId)
		})
	})

	describe("getRoutineDeadlinesForAppByScreeningSelection", () => {
		it("returns deadline for routine when app has an active screening selection", async () => {
			const sectionId = await createSection("Seksjon Bred Elv")
			const appId = await createApp("Tung Stein")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-DEAD-SEL.01-${uid()}`)
			const { choiceId } = await createQuestion("Er systemet kritisk?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Varm Sol",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")

			const deadlines = await getRoutineDeadlinesForAppByScreeningSelection(appId)
			expect(deadlines.map((d) => d.routine?.id)).toContain(routine.id)
		})

		it("omits routine deadline when the app's screening selection is archived", async () => {
			const sectionId = await createSection("Seksjon Kald Vinter")
			const appId = await createApp("Stille Natt")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-DEAD-SEL.02-${uid()}`)
			const { choiceId } = await createQuestion("Lagres kryptonøkler?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Frisk Vind",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")
			await archiveSelection(appId, choiceEffectId)

			const deadlines = await getRoutineDeadlinesForAppByScreeningSelection(appId)
			expect(deadlines.map((d) => d.routine?.id)).not.toContain(routine.id)
		})

		it("omits routine deadline when the selected routine belongs to a different section than the app (legacy cross-section data)", async () => {
			const sectionId = await createSection("Seksjon Fremmed Fjell")
			const otherSectionId = await createSection("Seksjon Egen Dal")
			const appId = await createApp("Ensom Bre")
			await assignAppToSection(appId, otherSectionId)
			const controlId = await createControl(`K-DEAD-SEL.03-${uid()}`)
			const { choiceId } = await createQuestion("Deles kontroll på tvers av seksjoner?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Annen Seksjon",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			// Simulates a selection written before section-scoping was enforced.
			await insertRawRoutineSelection(appId, choiceEffectId, routine.id)

			const deadlines = await getRoutineDeadlinesForAppByScreeningSelection(appId)
			expect(deadlines.map((d) => d.routine?.id)).not.toContain(routine.id)
		})
	})

	describe("getRoutineDeadlinesWithControls — screeningSelectionQuestion", () => {
		it("attaches question id and text to a screening_selection routine", async () => {
			const sectionId = await createSection("Seksjon Grønn Dal")
			const appId = await createApp("Blå Bekk")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-SSQ.01-${uid()}`)
			const { questionId, choiceId } = await createQuestion("Håndterer systemet sensitive data?", sectionId)
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Hvit Sky",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)
			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")

			const deadlines = await getRoutineDeadlinesWithControls(appId)
			const match = deadlines.find((d) => d.routine?.id === routine.id)

			expect(match).toBeDefined()
			expect(match?.matchSource).toBe("screening_selection")
			expect(match?.screeningSelectionQuestion).toMatchObject({
				id: questionId,
				questionText: "Håndterer systemet sensitive data?",
				sectionId,
			})
		})

		it("does not attach screeningSelectionQuestion for routines matched by other sources", async () => {
			const sectionId = await createSection("Seksjon Sterk Vind")
			const appId = await createApp("Rolig Hav")
			const controlId = await createControl(`K-SSQ.02-${uid()}`)
			const { choiceId } = await createQuestion("Har systemet ekstern pålogging?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			// Link the app to the section via dev_team + application_team_mapping
			const db = getTestDb()
			const teamSlug = `team-${uid()}`
			const teamResult = await db.execute(
				sql`INSERT INTO dev_teams (name, slug, section_id, created_by, updated_by) VALUES (${teamSlug}, ${teamSlug}, ${sectionId}, 'Z990001', 'Z990001') RETURNING id`,
			)
			const teamId = (teamResult.rows[0] as { id: string }).id
			await db.execute(
				sql`INSERT INTO application_team_mappings (application_id, dev_team_id, created_by) VALUES (${appId}, ${teamId}, 'Z990001')`,
			)

			// Create a section-wide routine (matched via "section", not "screening_selection")
			const sectionRoutine = await createRoutine({
				sectionId,
				name: "Rutine Klar Dag",
				description: "Seksjonsrutine",
				frequency: "annually",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: true,
				responsibleRole: "tech_manager",
				isSectionRoutine: true,
				sectionRoutineOwnerRole: "tech_manager",
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(sectionRoutine.id)

			// Also create a screening_selection routine to confirm the section one is distinct
			const selectionRoutine = await createRoutine({
				sectionId,
				name: "Rutine Sterk Strøm",
				description: "Valgt via spørsmål",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(selectionRoutine.id)
			await saveRoutineSelection(appId, choiceEffectId, selectionRoutine.id, "Z990001")

			const deadlines = await getRoutineDeadlinesWithControls(appId)

			const sectionMatch = deadlines.find((d) => d.routine?.id === sectionRoutine.id)
			expect(sectionMatch).toBeDefined()
			expect(sectionMatch?.matchSource).toBe("section")
			expect(sectionMatch?.screeningSelectionQuestion).toBeUndefined()

			const selectionMatch = deadlines.find((d) => d.routine?.id === selectionRoutine.id)
			expect(selectionMatch).toBeDefined()
			expect(selectionMatch?.matchSource).toBe("screening_selection")
			expect(selectionMatch?.screeningSelectionQuestion).toBeDefined()
		})

		it("returns screeningSelectionQuestion with question details when a routine selection links to a question", async () => {
			const sectionId = await createSection("Seksjon Mørk Natt")
			const appId = await createApp("Dyp Fjord")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-SSQ.03-${uid()}`)
			const { questionId, choiceId } = await createQuestion("Behandles betalingsdata?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Grå Stein",
				description: "Testrutine",
				frequency: "annually",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)
			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")

			const deadlines = await getRoutineDeadlinesWithControls(appId)
			const match = deadlines.find((d) => d.routine?.id === routine.id)

			expect(match?.screeningSelectionQuestion).toMatchObject({
				id: questionId,
				questionText: "Behandles betalingsdata?",
			})
		})

		it("attaches the most recently selected question when two choice effects from different questions both select the same routine", async () => {
			// This test verifies the orderBy(desc(selectedAt)) fix: when a routine
			// is reached via two different choice effects (from two different questions),
			// the Map deduplication picks the FIRST row returned — which must be the
			// most recently selected one.
			const db = getTestDb()
			const sectionId = await createSection("Seksjon Lys Vinter")
			const appId = await createApp("Frisk Bris")
			await assignAppToSection(appId, sectionId)

			const controlIdA = await createControl(`K-SSQ.04A-${uid()}`)
			const controlIdB = await createControl(`K-SSQ.04B-${uid()}`)
			const { questionId: questionIdA, choiceId: choiceIdA } = await createQuestion(
				"Eldre spørsmål om lagringstype?",
				sectionId,
			)
			const { questionId: questionIdB, choiceId: choiceIdB } = await createQuestion(
				"Nyere spørsmål om tilgangskontroll?",
				sectionId,
			)
			const choiceEffectIdA = await createChoiceEffect(choiceIdA, controlIdA)
			const choiceEffectIdB = await createChoiceEffect(choiceIdB, controlIdB)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Skarp Kant",
				description: "Valgt via to ulike spørsmål",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			// Select via question A (older) — backdate its selectedAt so B is clearly newer
			await saveRoutineSelection(appId, choiceEffectIdA, routine.id, "Z990001")
			await db.execute(
				sql`UPDATE screening_routine_selections SET selected_at = NOW() - INTERVAL '1 hour' WHERE application_id = ${appId} AND choice_effect_id = ${choiceEffectIdA} AND archived_at IS NULL`,
			)

			// Select via question B (newer)
			await saveRoutineSelection(appId, choiceEffectIdB, routine.id, "Z990002")

			const deadlines = await getRoutineDeadlinesWithControls(appId)
			const match = deadlines.find((d) => d.routine?.id === routine.id)

			expect(match).toBeDefined()
			expect(match?.matchSource).toBe("screening_selection")

			// The most recent selection (via question B) must win
			expect(match?.screeningSelectionQuestion?.id).toBe(questionIdB)
			expect(match?.screeningSelectionQuestion?.questionText).toBe("Nyere spørsmål om tilgangskontroll?")
			// The older question A must NOT be returned
			expect(match?.screeningSelectionQuestion?.id).not.toBe(questionIdA)
		})

		it("returns null screeningSelectionQuestion when the routine selection is archived", async () => {
			const sectionId = await createSection("Seksjon Blå Himmel")
			const appId = await createApp("Stille Strand")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-SSQ.05-${uid()}`)
			const { choiceId } = await createQuestion("Er systemet offentlig tilgjengelig?", sectionId)
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Gul Sand",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)
			await saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")
			await archiveSelection(appId, choiceEffectId)

			const deadlines = await getRoutineDeadlinesWithControls(appId)

			// The routine itself should no longer appear via screening_selection
			const match = deadlines.find((d) => d.routine?.id === routine.id)
			expect(match).toBeUndefined()
		})
	})

	describe("saveRoutineSelection — section-scoping guard", () => {
		it("rejects selecting a routine that belongs to a different section than the app", async () => {
			const sectionId = await createSection("Seksjon Rutine Hjemme")
			const otherSectionId = await createSection("Seksjon Rutine Borte")
			const appId = await createApp("Reisende Fjord")
			await assignAppToSection(appId, otherSectionId)
			const controlId = await createControl(`K-GUARD.01-${uid()}`)
			const { choiceId } = await createQuestion("Deles kontroll på tvers av seksjoner?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Ikke Din Seksjon",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			await expect(saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")).rejects.toThrow(
				/tilhører en annen seksjon/,
			)
		})

		it("allows selecting a routine that belongs to the app's own section", async () => {
			const sectionId = await createSection("Seksjon Rutine Egen")
			const appId = await createApp("Trofast Elv")
			await assignAppToSection(appId, sectionId)
			const controlId = await createControl(`K-GUARD.02-${uid()}`)
			const { choiceId } = await createQuestion("Deles kontroll innad i seksjonen?")
			const choiceEffectId = await createChoiceEffect(choiceId, controlId)

			const routine = await createRoutine({
				sectionId,
				name: "Rutine Egen Seksjon",
				description: "Testrutine",
				frequency: "quarterly",
				screeningQuestionId: null,
				screeningChoiceValue: null,
				appliesToAllInSection: false,
				responsibleRole: "tech_manager",
				isSectionRoutine: false,
				persistenceLinks: [],
				technologyElementIds: [],
				controlIds: [],
				createdBy: "Z990001",
			})
			await setRoutineApproved(routine.id)

			await expect(saveRoutineSelection(appId, choiceEffectId, routine.id, "Z990001")).resolves.not.toThrow()
		})
	})
})
