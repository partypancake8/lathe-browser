// What a saved download starts with: to tell a file from a web page that came in its place.
import fs from 'node:fs'

const HEAD_BYTES = 1024

/** the first bytes of a file (none when it cannot be read) */
export function fileHead(file: string): Buffer {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(HEAD_BYTES)
    return buf.subarray(0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0))
  } catch {
    return Buffer.alloc(0)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** a web page by its first bytes: the tags browsers go by, after a byte order mark, spaces, comments and an XML line */
export function startsAsPage(head: Buffer): boolean {
  let text: string
  if (head[0] === 0xff && head[1] === 0xfe) text = head.toString('utf16le')
  else if (head[0] === 0xfe && head[1] === 0xff) text = Buffer.from(head.subarray(0, head.length & ~1)).swap16().toString('utf16le')
  else text = head.toString('utf8')
  const start = text.replace(/^\ufeff/, '').replace(/^(\s+|<!--[\s\S]*?-->|<\?xml[^>]*\?>)+/i, '')
  // a comment longer than what was read: only pages start so
  return /^(<!doctype\s+html|<!--|<(html|head|body|title|script|style|meta|link|iframe|div|table|font|center|form|h1|br|p|a|b)[\s/>])/i.test(start)
}

export const isPageName = (name: string): boolean => /\.(x?html?|xht|shtml)$/i.test(name)
