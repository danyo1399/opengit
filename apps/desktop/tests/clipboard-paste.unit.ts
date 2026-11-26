import { describe, expect, it } from 'vitest'
import { pathsFromPlist, pathsFromUriList } from '../src/main/clipboardFiles'
import { shellPath } from '../src/renderer/src/util/paths'

describe('pasting copied files into a terminal', () => {
  it('reads the paths the Finder puts on the clipboard', () => {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><array><string>/Users/me/Shot 1.png</string><string>/tmp/a&amp;b&#233;.txt</string></array></plist>`
    expect(pathsFromPlist(plist)).toEqual(['/Users/me/Shot 1.png', '/tmp/a&bé.txt'])
    expect(pathsFromPlist('')).toEqual([])
  })

  it('reads the local files in a URI list, and nothing else', () => {
    expect(pathsFromUriList('copy\nfile:///home/me/My%20Shot.png\r\nhttps://example.com/x.png\n')).toEqual(['/home/me/My Shot.png'])
  })

  it('escapes a path as a terminal window does', () => {
    expect(shellPath('/tmp/opengit-clipboard-1.png', false)).toBe('/tmp/opengit-clipboard-1.png')
    expect(shellPath("/Users/me/Shot (1)'s.png", false)).toBe("/Users/me/Shot\\ \\(1\\)\\'s.png")
    expect(shellPath('C:\\Users\\me\\My Shot.png', true)).toBe('"C:\\Users\\me\\My Shot.png"')
  })
})
