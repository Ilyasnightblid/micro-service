// Error body of every service: {error: {code, message, correlationId, fields?}} (api/openapi/order.yaml).

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'OUT_OF_STOCK'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'CATALOG_UNAVAILABLE'
  | 'INVALID_TRANSITION'
  | 'ORDER_ALREADY_ASSIGNED'
  | 'ORDER_IN_DELIVERY'
  | 'INTERNAL_ERROR';

export type FieldError = { field: string; message: string };

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly fields: FieldError[] | undefined;

  constructor(statusCode: number, code: ErrorCode, message: string, fields?: FieldError[]) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.fields = fields;
  }
}

export function errorBody(code: ErrorCode, message: string, correlationId: string, fields?: FieldError[]) {
  return { error: fields ? { code, message, correlationId, fields } : { code, message, correlationId } };
}

/** Ajv error (instancePath "/lines/0/quantity") -> contract field name "lines[0].quantity". */
export function toFieldName(instancePath: string, missingProperty?: string): string {
  const parts = instancePath.split('/').filter(Boolean);
  if (missingProperty) parts.push(missingProperty);
  return parts.reduce((acc, part) => (/^\d+$/.test(part) ? `${acc}[${part}]` : acc ? `${acc}.${part}` : part), '');
}
