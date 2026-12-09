// How the favorites grid is split into rows: balanced rows, each row sharing the full width equally.
/** the narrowest a tile may get before the grid adds a row, plus the gap between tiles (points) */
export const FAV_MIN_TILE = 52
export const FAV_GAP = 8

/** tiles that fit side by side in a row of the given width */
export function favoritesPerRow(width: number): number {
  return Math.max(1, Math.floor((width + FAV_GAP) / (FAV_MIN_TILE + FAV_GAP)))
}

/**
 * Tiles per row for `count` favorites in a grid `width` points wide. One row while it stays comfortable (up to
 * three tiles at the usual width, a full row when the sidebar is wide), otherwise the fewest rows that fit,
 * spread evenly with the longer rows first (4: 2+2, 5: 3+2, 6: 3+3, 7: 4+3, 8: 4+4 at the usual width).
 */
export function favoritesRows(count: number, width: number): number[] {
  if (count <= 0) return []
  const per = favoritesPerRow(width)
  const oneRow = per >= 5 ? per : Math.max(1, per - 1)
  const rows = count <= oneRow ? 1 : Math.max(2, Math.ceil(count / per))
  const base = Math.floor(count / rows)
  const extra = count % rows
  return Array.from({ length: rows }, (_, i) => base + (i < extra ? 1 : 0))
}
