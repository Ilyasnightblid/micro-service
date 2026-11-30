// Error body of every service: {error: {code, message, correlationId, fields?}} (api/openapi/order.yaml).

export type FieldError = { field: string; message: string };

/** An error answered as-is to the client. `code` is one of the codes listed in the service's contract. */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fields: FieldError[] | undefined;

  constructor(statusCode: number, code: string, message: string, fields?: FieldError[]) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.fields = fields;
  }
}

export function errorBody(code: string, message: string, correlationId: string, fields?: FieldError[]) {
  return { error: fields ? { code, message, correlationId, fields } : { code, message, correlationId } };
}

/** Ajv error (instancePath "/lines/0/quantity") -> contract field name "lines[0].quantity". */
export function toFieldName(instancePath: string, missingProperty?: string): string {
  const parts = instancePath.split('/').filter(Boolean);
  if (missingProperty) parts.push(missingProperty);
  return parts.reduce((acc, part) => (/^\d+$/.test(part) ? `${acc}[${part}]` : acc ? `${acc}.${part}` : part), '');
}

/** PostgreSQL unique violation (SQLSTATE 23505). */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}
