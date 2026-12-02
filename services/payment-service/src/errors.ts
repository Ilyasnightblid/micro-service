/**
 * Error response builder matching the OpenAPI Error schema.
 */
export function errorBody(
  code: string,
  message: string,
  correlationId: string,
) {
  return { error: { code, message, correlationId } };
}
