import { expect, it } from 'vitest'
import { captureRendererFailure } from './renderer-logging'

const operationId = 'bc8a77a8-b1ef-45c2-b93a-fb9ea1173282'

it('keeps the operation and sanitized provider diagnostics from a rejected preload call', () => {
  const result = captureRendererFailure({ code: 'MODEL_REQUEST_FAILED', source: 'provider', httpStatus: 429, operationId,
    action: 'Rate limit exceeded. Authorization: Bearer private-key' })
  expect(result).toMatchObject({ operationId, evidence: { err: {
    origin: 'provider', code: 'MODEL_REQUEST_FAILED', httpStatus: 429, detail: 'Rate limit exceeded. Authorization: [redacted]',
  } } })
  expect(JSON.stringify(result)).not.toContain('private-key')
})

it('preserves the Whomi decision and operation while keeping localized actions out of the evidence', () => {
  const action = '请选择可用操作。'
  const result = captureRendererFailure({ code: 'INVALID_METHOD', action, operationId, httpStatus: 400 })
  expect(result).toMatchObject({ operationId, evidence: { err: {
    origin: 'whomi', code: 'INVALID_METHOD', decisionCode: 'INVALID_METHOD', httpStatus: 400, detail: 'Whomi operation failed: INVALID_METHOD',
  } } })
  expect(JSON.stringify(result)).not.toContain(action)
})

it.each(['private message', { message: 'private message' }, { code: 'MODEL_REQUEST_FAILED', action: 'private message', extra: true }])(
  'omits arbitrary rejection values', reason => {
    expect(captureRendererFailure(reason)).toEqual({ evidence: { failureId: expect.any(String), err: { name: 'Error', origin: 'runtime' } } })
  })
