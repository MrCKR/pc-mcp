const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('pcMcp', {
  invoke: payload => ipcRenderer.invoke('pcmcp:action', payload),
  onState: callback => {
    const listener = (_event, state) => callback(state)
    ipcRenderer.on('pcmcp:state', listener)
    return () => ipcRenderer.removeListener('pcmcp:state', listener)
  },
})
