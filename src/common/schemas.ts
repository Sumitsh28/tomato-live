import { Type } from '@sinclair/typebox';

export const ErrorSchema = Type.Object(
  {
    error: Type.Object({
      code: Type.String({ examples: ['ILLEGAL_TRANSITION'] }),
      message: Type.String(),
      details: Type.Optional(Type.Any()),
      request_id: Type.String(),
    }),
  },
  { $id: 'Error', description: 'Every error uses this shape' },
);

export const LatLngSchema = Type.Object({ lat: Type.Number({ minimum: -90, maximum: 90 }), lng: Type.Number({ minimum: -180, maximum: 180 }) });

export const OrderSchema = Type.Object(
  {
    id: Type.String({ format: 'uuid' }),
    status: Type.Union(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].map((s) => Type.Literal(s))),
    total: Type.Number(),
    currency: Type.String(),
    payment_status: Type.String(),
    customer_id: Type.String(),
    restaurant_id: Type.String(),
    rider_id: Type.Union([Type.String(), Type.Null()]),
    dispatch_status: Type.String(),
    pickup: LatLngSchema,
    drop: LatLngSchema,
  },
  { additionalProperties: true, $id: 'Order' },
);

export const errResponses = (...codes: number[]) =>
  Object.fromEntries(codes.map((c) => [c, { $ref: 'Error#', description: ({ 400: 'Validation error', 401: 'Not authenticated', 403: 'Forbidden', 404: 'Not found', 409: 'Conflict', 413: 'Too large', 422: 'Unprocessable', 429: 'Rate limited' } as Record<number, string>)[c] ?? 'Error' }]));

export const IdParam = Type.Object({ id: Type.String() });
