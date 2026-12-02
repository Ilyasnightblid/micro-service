/**
 * Error response builder matching the OpenAPI Error schema.
 */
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
