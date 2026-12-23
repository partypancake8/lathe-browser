// The name of the folder in Application Support that holds the person's data. It is an identifier, not the name the
// app shows: the profile, saved state, extensions and downloads list of every installed copy are in it.
import { app } from 'electron'
import path from 'node:path'

export const DATA_FOLDER = 'swyr'

/** a data folder that follows the app's name is set to DATA_FOLDER; one that was chosen by path is left as it is */
export function pinDataFolder(): void {
  const support = app.getPath('appData')
  if (app.getPath('userData') === path.join(support, app.getName())) app.setPath('userData', path.join(support, DATA_FOLDER))
}
