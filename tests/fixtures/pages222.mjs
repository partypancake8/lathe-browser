// A made-up browsing history for the checks of the command bar's search: 60 sites on example domains, about 300 visits.
// The names of sites, firms and places in it are invented.
// In tests/unit.mjs the pages are as they are here; tests/fuzzy222-e2e.mjs puts the ones it opens on this machine's
// own server. Ages are in days; a page is [host, path, title, visits, age of the newest visit, days between visits].
const DAY = 86_400_000

const PAGES = [
  ['brindlecode.example', '/', 'Brindlecode home', 12, 1, 3],
  ['brindlecode.example', '/corvane/engine/pulls', 'Pull requests of the engine', 9, 1, 2],
  ['brindlecode.example', '/corvane/engine/issues/42', 'Sidebar flickers on resize, issue 42', 2, 5, 1],
  ['brindlework.example', '/tools/pipeline', 'Pipeline status', 2, 40, 5],
  ['www.ferndollop-kitchen.example', '/recipes/creme-brulee', 'Crème brûlée in four steps', 3, 9, 2],
  ['www.ferndollop-kitchen.example', '/recipes/lasagna', 'Grandma’s lasagna', 4, 15, 3],
  ['docs.example', '/vostrill/ledgers/quarterly', 'Quarterly plan, Vostrill Ledgers', 8, 1, 2],
  ['mail.example', '/inbox', 'Inbox', 40, 0, 1],
  ['weather.example', '/wexholm/hourly', 'Hourly forecast', 14, 0, 1],
  ['maps.example', '/route/lake-loop', 'Upper lake loop by bicycle', 2, 20, 4],
  ['news.example', '/2026/robotics-prize', 'Robotics prize goes to a student team', 1, 6, 1],
  ['oldforum.example', '/thread/bearing-press', 'Bearing press tricks', 1, 700, 1],
  ['machinist.example', '/bearing/press-fits', 'Bearing press fits explained', 11, 1, 2],
  ['shop.example', '/cart/checkout', 'Checkout', 3, 3, 2],
  ['www.mooring-radio.example', '/live/jazz', 'Live jazz', 6, 2, 2],
  ['calendar.example', '/week', 'This week', 25, 0, 1],
  ['xn--brnlau-4ya.example', '/', 'Brünlau town map', 1, 30, 1],
  ['library.example', '/catalog/search?q=turbine', 'Catalog: turbine', 1, 12, 1]
]
const WORDS = ['alder', 'birch', 'cedar', 'dogwood', 'elm', 'fir', 'hazel', 'juniper', 'larch', 'maple', 'oak', 'pine', 'rowan', 'spruce', 'willow', 'yew']
for (let i = 0; i < 45; i++) {
  const a = WORDS[i % 16]
  const b = WORDS[(i * 7 + 3) % 16]
  PAGES.push([`${a}${i}.example.${['com', 'org', 'net'][i % 3]}`, `/${b}/notes-${i}`, `Notes on ${b} ${i}`, 1 + (i % 6), 2 + i * 3, 4])
}

/** the visits, oldest first, as a history file has them */
export function visits(now, at = (host, path) => `https://${host}${path}`) {
  return PAGES.flatMap(([host, path, title, n, age, gap]) => Array.from({ length: n }, (_, k) => ({ url: at(host, path), title, visitedAt: Math.round(now - (age + k * gap) * DAY - 60_000) }))).sort((a, b) => a.visitedAt - b.visitedAt)
}

export const BOOKMARKS = [
  { host: 'handbook.example', path: '/safety/kiln-setup', title: 'Kiln setup sheet', folder: 'Workshop' },
  { host: 'machinist.example', path: '/feeds-and-speeds', title: 'Feeds and speeds chart', folder: 'Workshop' }
]
export const TABS = [
  { host: 'chat.example', path: '/rooms/turbine-team', title: 'Turbine team room' },
  { host: 'weather.example', path: '/wexholm/hourly', title: 'Hourly forecast' }
]

/** kind of query, what is typed, and the page that is to come first ("host/path") */
export const QUERIES = [
  ['start of the host', 'brin', 'brindlecode.example/'],
  ['middle of the host', 'kitchen', 'www.ferndollop-kitchen.example/'],
  ['word of the title', 'forecast', 'weather.example/wexholm/hourly'],
  ['two words, other order', 'press bearing', 'machinist.example/bearing/press-fits'],
  ['word of the path', 'checkout', 'shop.example/cart/checkout'],
  ['words of host and title', 'news robotics', 'news.example/2026/robotics-prize'],
  ['letters left out', 'vstrl ldgrs', 'docs.example/vostrill/ledgers/quarterly'],
  ['one wrong letter', 'lasogna', 'www.ferndollop-kitchen.example/recipes/lasagna'],
  ['two letters swapped', 'brindelcode', 'brindlecode.example/'],
  ['other case', 'LIVE Jazz', 'www.mooring-radio.example/live/jazz'],
  ['no accents typed', 'creme brulee', 'www.ferndollop-kitchen.example/recipes/creme-brulee'],
  ['accents typed', 'láke lóop', 'maps.example/route/lake-loop'],
  ['old and rare, or new and often', 'bearing', 'machinist.example/bearing/press-fits'],
  ['an open tab', 'turbine', 'chat.example/rooms/turbine-team'],
  ['a bookmark', 'setup kiln', 'handbook.example/safety/kiln-setup'],
  ['scheme typed', 'https://brindlec', 'brindlecode.example/'],
  ['www. typed', 'www.brindlecode.example/corvane', 'brindlecode.example/corvane/engine/pulls']
]
