export const rendererErrorChannel = 'whomi:renderer-error'
export type RendererErrorEvent = 'ui.error' | 'ui.unhandled_rejection'
export function isRendererErrorEvent(value: unknown): value is RendererErrorEvent {
  return value === 'ui.error' || value === 'ui.unhandled_rejection'
}
