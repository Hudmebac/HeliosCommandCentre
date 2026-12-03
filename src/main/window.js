'use strict';
/** Window factory: the main console and detached monitor panels. */
const path = require('node:path');
const { BrowserWindow, screen } = require('electron');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');

function baseWebPreferences() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: true,
    spellcheck: false,
    devTools: process.env.HELIOS_DEVTOOLS === '1',
  };
}

function displayForWindow(window) {
  return screen.getDisplayMatching(window.getBounds());
}

/**
 * Fill the display the window is currently on. This stays a normal moveable
 * window (rather than a maximized one), so the operator can still drag it to
 * another monitor. The work area excludes the taskbar.
 */
function fitWindowToDisplay(window, targetDisplay) {
  if (!window || window.isDestroyed()) return null;
  const display = targetDisplay || displayForWindow(window);
  if (!display) return null;
  if (window.isFullScreen()) {
    return {
      fullscreen: true,
      fitted: false,
      displayId: display.id,
      bounds: window.getBounds(),
    };
  }
  const area = display.workArea;
  if (window.isMaximized()) window.unmaximize();
  const [minWidth, minHeight] = window.getMinimumSize();
  if (area.width < minWidth || area.height < minHeight) {
    window.setMinimumSize(Math.min(minWidth, area.width), Math.min(minHeight, area.height));
  }
  window.setBounds({ x: area.x, y: area.y, width: area.width, height: area.height });
  return {
    fullscreen: false,
    fitted: true,
    displayId: display.id,
    bounds: window.getBounds(),
  };
}

/** Toggle OS fullscreen and wait for the platform to finish the transition. */
function toggleFullScreen(window) {
  return new Promise((resolve, reject) => {
    if (!window || window.isDestroyed()) {
      reject(new Error('no window'));
      return;
    }
    const target = !window.isFullScreen();
    const eventName = target ? 'enter-full-screen' : 'leave-full-screen';
    let timer = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      window.removeListener(eventName, finish);
      resolve({
        fullscreen: window.isFullScreen(),
        displayId: displayForWindow(window).id,
        bounds: window.getBounds(),
      });
    };
    window.once(eventName, finish);
    timer = setTimeout(finish, 1200);
    try {
      window.setFullScreen(target);
    } catch (error) {
      if (timer) clearTimeout(timer);
      window.removeListener(eventName, finish);
      reject(error);
    }
  });
}

/**
 * When the window is dragged to another monitor, after the move settles, fill
 * that monitor's work area. A short guard prevents the resulting setBounds call
 * from starting another fit loop.
 */
function watchDisplayChanges(window) {
  let lastDisplayId = displayForWindow(window).id;
  let timer = null;
  let fitting = false;

  const fit = (display) => {
    if (fitting || window.isDestroyed() || window.isFullScreen()) return;
    fitting = true;
    lastDisplayId = display.id;
    fitWindowToDisplay(window, display);
    setTimeout(() => {
      fitting = false;
    }, 160);
  };

  const schedule = () => {
    if (window.isDestroyed()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (window.isDestroyed() || window.isFullScreen()) return;
      const display = displayForWindow(window);
      if (!display || display.id === lastDisplayId) return;
      fit(display);
    }, 300);
  };

  const onMetrics = (_event, display) => {
    if (window.isDestroyed() || window.isFullScreen()) return;
    const current = displayForWindow(window);
    if (!current || (display && display.id !== current.id)) return;
    fit(current);
  };

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (!window.isDestroyed()) window.removeListener('move', schedule);
    screen.removeListener('display-metrics-changed', onMetrics);
    screen.removeListener('display-added', schedule);
    screen.removeListener('display-removed', schedule);
  };

  window.on('move', schedule);
  window.on('closed', cleanup);
  screen.on('display-metrics-changed', onMetrics);
  screen.on('display-added', schedule);
  screen.on('display-removed', schedule);
}

function createMainWindow(options) {
  const opts = options || {};
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.workAreaSize;
  const window = new BrowserWindow({
    width: Math.min(1720, Math.max(1200, Math.round(width * 0.86))),
    height: Math.min(1080, Math.max(760, Math.round(height * 0.88))),
    minWidth: 980,
    minHeight: 640,
    show: false,
    backgroundColor: '#0f1115',
    title: 'Helios Command Centre',
    autoHideMenuBar: true,
    fullscreenable: true,
    webPreferences: baseWebPreferences(),
  });
  const query = new URLSearchParams(opts.query || {}).toString();
  window.loadURL(`app://helios/index.html${query ? `?${query}` : ''}`);
  window.once('ready-to-show', () => {
    if (!opts.hidden) window.show();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const reportFullscreen = (fullscreen) => {
    if (!window.isDestroyed()) {
      window.webContents.send('helios:window:fullscreen', { fullscreen });
    }
  };
  window.on('enter-full-screen', () => reportFullscreen(true));
  window.on('leave-full-screen', () => reportFullscreen(false));
  watchDisplayChanges(window);
  return window;
}

function createPopoutWindow(options) {
  const opts = options || {};
  const display = screen.getPrimaryDisplay();
  const area = display.workAreaSize;
  const window = new BrowserWindow({
    width: opts.widgetId ? 560 : Math.round(area.width * 0.45),
    height: opts.widgetId ? 420 : Math.round(area.height * 0.6),
    minWidth: 360,
    minHeight: 240,
    show: false,
    backgroundColor: '#0f1115',
    title: opts.widgetId ? 'Helios · widget' : 'Helios · panel',
    autoHideMenuBar: true,
    webPreferences: baseWebPreferences(),
  });
  const query = new URLSearchParams({
    popout: '1',
    dashboardId: opts.dashboardId || '',
    widgetId: opts.widgetId || '',
  }).toString();
  window.loadURL(`app://helios/index.html?${query}`);
  window.once('ready-to-show', () => window.show());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return window;
}

module.exports = {
  createMainWindow,
  createPopoutWindow,
  fitWindowToDisplay,
  toggleFullScreen,
  RENDERER_DIR,
};
