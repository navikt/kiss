import { and, eq, exists, inArray, isNotNull, isNull, ne, not, notInArray, or } from "drizzle-orm"
import { db } from "../connection.server"
import {
	routineControls,
	routineGroupClassificationLinks,
	routineOracleRoleCriticalityLinks,
	routinePersistenceLinks,
	routineScreeningQuestions,
	routines,
} from "../schema/routines"
import { rulesetRoutines, rulesets } from "../schema/rulesets"
import {
	screeningChoiceEffects,
	screeningQuestionChoices,
	screeningQuestions,
	screeningRoutineSelections,
} from "../schema/screening"
import { getEffectiveAppIdsInSection } from "./sections.server"

export async function getRoutineIdsMissingApplicationLink(
	sectionId: string,
	routineIds: string[],
): Promise<Set<string>> {
	if (routineIds.length === 0) return new Set()

	const availableQuestion = and(
		eq(screeningQuestions.status, "approved"),
		isNull(screeningQuestions.archivedAt),
		or(isNull(screeningQuestions.sectionId), eq(screeningQuestions.sectionId, sectionId)),
	)
	const currentScreeningLinks = db
		.select({ id: routineScreeningQuestions.id })
		.from(routineScreeningQuestions)
		.where(and(eq(routineScreeningQuestions.routineId, routines.id), isNull(routineScreeningQuestions.archivedAt)))
	const isUsableScreeningAnswer = (
		value: typeof routineScreeningQuestions.choiceValue | typeof routines.screeningChoiceValue,
	) =>
		and(
			ne(value, ""),
			or(
				notInArray(screeningQuestions.answerType, ["boolean", "single_choice"]),
				exists(
					db
						.select({ id: screeningQuestionChoices.id })
						.from(screeningQuestionChoices)
						.where(
							and(
								eq(screeningQuestionChoices.questionId, screeningQuestions.id),
								eq(screeningQuestionChoices.label, value),
								isNull(screeningQuestionChoices.archivedAt),
							),
						),
				),
			),
		)
	const hasScreeningAnswerLink = exists(
		db
			.select({ id: screeningQuestions.id })
			.from(screeningQuestions)
			.leftJoin(
				routineScreeningQuestions,
				and(
					eq(routineScreeningQuestions.routineId, routines.id),
					eq(routineScreeningQuestions.questionId, screeningQuestions.id),
					isNull(routineScreeningQuestions.archivedAt),
				),
			)
			.where(
				and(
					availableQuestion,
					or(
						isUsableScreeningAnswer(routineScreeningQuestions.choiceValue),
						and(
							not(exists(currentScreeningLinks)),
							eq(routines.screeningQuestionId, screeningQuestions.id),
							isUsableScreeningAnswer(routines.screeningChoiceValue),
						),
					),
				),
			),
	)
	const hasScreeningChoice = exists(
		db
			.select({ id: screeningChoiceEffects.id })
			.from(routineControls)
			.innerJoin(screeningChoiceEffects, eq(screeningChoiceEffects.controlId, routineControls.controlId))
			.innerJoin(screeningQuestionChoices, eq(screeningQuestionChoices.id, screeningChoiceEffects.choiceId))
			.innerJoin(screeningQuestions, eq(screeningQuestions.id, screeningQuestionChoices.questionId))
			.where(
				and(
					eq(routineControls.routineId, routines.id),
					isNull(routineControls.archivedAt),
					isNull(screeningChoiceEffects.archivedAt),
					isNull(screeningQuestionChoices.archivedAt),
					availableQuestion,
					or(
						eq(screeningChoiceEffects.effect, "select_routine"),
						and(
							eq(screeningChoiceEffects.effect, "preset_routine"),
							eq(screeningChoiceEffects.presetRoutineId, routines.id),
						),
					),
				),
			),
	)
	const hasRuleset = exists(
		db
			.select({ id: rulesetRoutines.id })
			.from(rulesetRoutines)
			.innerJoin(rulesets, eq(rulesets.id, rulesetRoutines.rulesetId))
			.where(
				and(
					eq(rulesetRoutines.routineId, routines.id),
					isNull(rulesetRoutines.archivedAt),
					eq(rulesets.sectionId, sectionId),
					eq(rulesets.status, "active"),
					isNull(rulesets.archivedAt),
					exists(
						db
							.select({ id: screeningQuestions.id })
							.from(screeningQuestions)
							.where(
								and(
									availableQuestion,
									or(
										eq(screeningQuestions.rulesetId, rulesets.id),
										and(
											eq(screeningQuestions.answerType, "ruleset"),
											or(
												isNull(screeningQuestions.rulesetCategoryFilter),
												eq(screeningQuestions.rulesetCategoryFilter, ""),
												eq(screeningQuestions.rulesetCategoryFilter, rulesets.category),
											),
										),
									),
								),
							),
					),
				),
			),
	)

	const missing = await db
		.select({ id: routines.id })
		.from(routines)
		.where(
			and(
				eq(routines.sectionId, sectionId),
				inArray(routines.id, routineIds),
				isNull(routines.archivedAt),
				ne(routines.status, "archived"),
				ne(routines.status, "deleted"),
				isNull(routines.replacedByRoutineId),
				eq(routines.isSectionRoutine, 0),
				eq(routines.appliesToAllInSection, 0),
				not(hasScreeningAnswerLink),
				not(hasScreeningChoice),
				not(hasRuleset),
				not(
					exists(
						db
							.select({ id: routinePersistenceLinks.id })
							.from(routinePersistenceLinks)
							.where(
								and(
									eq(routinePersistenceLinks.routineId, routines.id),
									isNull(routinePersistenceLinks.archivedAt),
									or(
										isNotNull(routinePersistenceLinks.persistenceType),
										isNotNull(routinePersistenceLinks.dataClassification),
									),
								),
							),
					),
				),
				not(
					exists(
						db
							.select({ id: routineGroupClassificationLinks.id })
							.from(routineGroupClassificationLinks)
							.where(
								and(
									eq(routineGroupClassificationLinks.routineId, routines.id),
									isNull(routineGroupClassificationLinks.archivedAt),
								),
							),
					),
				),
				not(
					exists(
						db
							.select({ id: routineOracleRoleCriticalityLinks.id })
							.from(routineOracleRoleCriticalityLinks)
							.where(
								and(
									eq(routineOracleRoleCriticalityLinks.routineId, routines.id),
									isNull(routineOracleRoleCriticalityLinks.archivedAt),
								),
							),
					),
				),
			),
		)
	const missingIds = new Set(missing.map(({ id }) => id))
	if (missingIds.size === 0) return missingIds

	const selections = await db
		.selectDistinct({
			routineId: screeningRoutineSelections.routineId,
			applicationId: screeningRoutineSelections.applicationId,
		})
		.from(screeningRoutineSelections)
		.where(
			and(
				inArray(screeningRoutineSelections.routineId, [...missingIds]),
				isNull(screeningRoutineSelections.archivedAt),
			),
		)
	if (selections.length === 0) return missingIds

	const sectionAppIds = new Set(await getEffectiveAppIdsInSection(sectionId))
	for (const { routineId, applicationId } of selections) {
		if (routineId && sectionAppIds.has(applicationId)) missingIds.delete(routineId)
	}
	return missingIds
}
