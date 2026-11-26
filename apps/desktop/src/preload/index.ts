import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { OpenGitBridge } from '../shared/bridge'

const bridge: OpenGitBridge = {
  invoke: (method, args) => ipcRenderer.invoke('opengit:invoke', method, args),
  on: (event, listener) => {
    // Events share one channel; the first argument names the event.
    const handler = (_event: IpcRendererEvent, name: string, payload: unknown) => {
      if (name === event) listener(payload as never)
    }
    ipcRenderer.on('opengit:event', handler)
    return () => ipcRenderer.removeListener('opengit:event', handler)
  },
  log: (level, scope, message, context) => {
    try {
      ipcRenderer.send('opengit:log', level, scope, message, context)
    } catch {
      // A context that cannot be cloned: the line without it.
      ipcRenderer.send('opengit:log', level, scope, message)
    }
  },
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
}

contextBridge.exposeInMainWorld('opengit', bridge)
