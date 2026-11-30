import { captureFailure } from '../../../src/shared/log-emitter'
import type { createLogJournal } from './journal'

export function installMainFatalMonitor(journal: Pick<ReturnType<typeof createLogJournal>, 'fatalSync'>) {
  // A monitor can record the crash without changing Node's default exit behavior.
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    journal.fatalSync({ sub: 'process', event: 'process.uncaught_exception',
      ...captureFailure(error, { origin: 'runtime' }), data: { origin } })
  })
}
