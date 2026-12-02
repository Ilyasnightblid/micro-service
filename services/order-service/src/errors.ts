/**
 * Error response builders matching the contract format:
 * { error: { code, message, correlationId, fields? } }
 */

/** Structured error body matching the OpenAPI Error schema. */
export function errorBody(
  code: string,
  message: string,
  correlationId: string,
  fields?: { field: string; message: string }[],
) {
  return {
    error: {
      code,
      message,
      correlationId,
      ...(fields ? { fields } : {}),
    },
  };
}
