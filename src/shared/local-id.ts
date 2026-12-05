export const localId = (value: unknown): value is string => typeof value === 'string' && value.length <= 19 && /^[1-9][0-9]*$/.test(value) && BigInt(value) <= 9223372036854775807n
