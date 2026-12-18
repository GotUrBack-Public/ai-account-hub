'use strict';

// Preload for scripts/capture-screenshots.js. Gives the UI the same window.aiHub methods as
// src/preload-shell.js, read from that file so the two never drift apart, but every call goes to
// the sample data in the screenshot script instead of the real app.

const fs = require('fs');
const path = require('path');
const { contextBridge, ipcRenderer } = require('electron');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload-shell.js'), 'utf8');
const names = [...source.matchAll(/^ {2}(\w+): \(/gm)].map((m) => m[1]);

const api = {};
for (const name of names) {
  if (/^on[A-Z]/.test(name)) {
    api[name] = (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on(`demo:event:${name}`, listener);
      return () => ipcRenderer.removeListener(`demo:event:${name}`, listener);
    };
  } else if (name === 'reportNetworkStatus') {
    api[name] = () => {};
  } else {
    api[name] = (...args) => ipcRenderer.invoke('demo:call', name, args);
  }
}

contextBridge.exposeInMainWorld('aiHub', api);
