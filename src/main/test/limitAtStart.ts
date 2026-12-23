// The first import of index.ts: modules read test switches while they load, so this runs before them.
import { app } from 'electron'
import { limitTestSwitches } from './testSwitches'

limitTestSwitches(process.env, app.isPackaged)
