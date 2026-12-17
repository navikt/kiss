import { INVALID_SPAN_CONTEXT, TraceFlags, trace } from "@opentelemetry/api"
import { afterEach, expect, it, vi } from "vitest"
import winston from "winston"

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
})

it("correlates production log events with the active span and omits invalid trace IDs", async () => {
	vi.stubEnv("NODE_ENV", "production")
	vi.resetModules()
	const spanContext = {
		traceId: "0123456789abcdef0123456789abcdef",
		spanId: "0123456789abcdef",
		traceFlags: TraceFlags.SAMPLED,
	}
	vi.spyOn(trace, "getActiveSpan")
		.mockReturnValueOnce(trace.wrapSpanContext(spanContext))
		.mockReturnValueOnce(trace.wrapSpanContext(INVALID_SPAN_CONTEXT))
	const log = vi.spyOn(winston.transports.Console.prototype, "log").mockImplementation((_info, done) => {
		if (typeof done === "function") done()
	})
	const { logger } = await import("~/lib/logger.server")

	logger.error("Outgoing HTTP request failed", { area: "oracle-revisjon" })
	logger.info("No active trace")

	expect(log.mock.calls[0]?.[0]).toMatchObject({
		trace_id: spanContext.traceId,
		span_id: spanContext.spanId,
		trace_flags: "01",
	})
	expect(log.mock.calls[1]?.[0]).not.toHaveProperty("trace_id")
})
