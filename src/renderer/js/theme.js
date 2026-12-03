/* Theme engine: writes tokens to CSS variables, applies accessibility flags. */
const TOKEN_VARS = {
  bg: '--bg',
  bgElevated: '--bg-elev',
  panel: '--panel',
  panelAlt: '--panel-alt',
  border: '--border',
  text: '--text',
  textMuted: '--muted',
  accent: '--accent',
  success: '--success',
  warning: '--warning',
  danger: '--danger',
  radius: '--radius',
};

export const THEME_PRESETS = {
  dark: {
    bg: '#0f1115',
    bgElevated: '#15181e',
    panel: '#191d24',
    panelAlt: '#20252e',
    border: '#313844',
    text: '#f0f2f6',
    textMuted: '#a2acba',
    accent: '#e8b35b',
    success: '#74d39b',
    warning: '#f2a65a',
    danger: '#f08080',
    radius: 10,
  },
  light: {
    bg: '#f3f1eb',
    bgElevated: '#faf9f5',
    panel: '#fefdfb',
    panelAlt: '#f6f3ec',
    border: '#dcd5c8',
    text: '#24221d',
    textMuted: '#6d685e',
    accent: '#8a5a12',
    success: '#237a4b',
    warning: '#9a5b00',
    danger: '#b42318',
    radius: 10,
  },
  ocean: {
    bg: '#07161c',
    bgElevated: '#0b1f28',
    panel: '#0e2731',
    panelAlt: '#12333f',
    border: '#24505d',
    text: '#e6f7fb',
    textMuted: '#91b7c2',
    accent: '#41d9e8',
    success: '#5ee0a0',
    warning: '#ffc857',
    danger: '#ff7a8a',
    radius: 12,
  },
  ember: {
    bg: '#170d0a',
    bgElevated: '#21120d',
    panel: '#291711',
    panelAlt: '#332018',
    border: '#553127',
    text: '#fff1e8',
    textMuted: '#c9a99a',
    accent: '#ff8a4c',
    success: '#8fd694',
    warning: '#ffd166',
    danger: '#ff6b6b',
    radius: 10,
  },
  forest: {
    bg: '#0b1410',
    bgElevated: '#101d17',
    panel: '#14251d',
    panelAlt: '#1a3026',
    border: '#2d4d3d',
    text: '#edf7f0',
    textMuted: '#9bb8a8',
    accent: '#7ee2a8',
    success: '#7ee2a8',
    warning: '#f4c95d',
    danger: '#ff8f8f',
    radius: 12,
  },
  violet: {
    bg: '#100d1a',
    bgElevated: '#171226',
    panel: '#1d1730',
    panelAlt: '#261e3d',
    border: '#433465',
    text: '#f4efff',
    textMuted: '#b8a8d9',
    accent: '#c39bff',
    success: '#8be0b0',
    warning: '#ffd479',
    danger: '#ff8fa8',
    radius: 12,
  },
  rose: {
    bg: '#fbf1f2',
    bgElevated: '#fff8f8',
    panel: '#fffcfc',
    panelAlt: '#f9ebed',
    border: '#e3c9ce',
    text: '#332027',
    textMuted: '#7d5f68',
    accent: '#b8325f',
    success: '#2e7d5b',
    warning: '#9a5b00',
    danger: '#b42318',
    radius: 12,
  },
  sand: {
    bg: '#f6f0e4',
    bgElevated: '#fffaf0',
    panel: '#fffdf8',
    panelAlt: '#f5ecdc',
    border: '#ddcfb8',
    text: '#332b1f',
    textMuted: '#7c6c54',
    accent: '#0f7b7a',
    success: '#2f7d4f',
    warning: '#a45f00',
    danger: '#b42318',
    radius: 8,
  },
  neon: {
    bg: '#05070c',
    bgElevated: '#080d16',
    panel: '#0b111c',
    panelAlt: '#101827',
    border: '#1d3a52',
    text: '#e8fbff',
    textMuted: '#8bb3c7',
    accent: '#39f6ff',
    success: '#5cffb0',
    warning: '#ffe66d',
    danger: '#ff4f9a',
    radius: 8,
  },
  synthwave: {
    bg: '#12051c',
    bgElevated: '#1c0a2b',
    panel: '#251038',
    panelAlt: '#30164a',
    border: '#5b2a78',
    text: '#fff0ff',
    textMuted: '#c7a5dd',
    accent: '#ff4fd8',
    success: '#6ef2c8',
    warning: '#ffd166',
    danger: '#ff5c7a',
    radius: 12,
  },
  terminal: {
    bg: '#030805',
    bgElevated: '#061009',
    panel: '#08160d',
    panelAlt: '#0c1e13',
    border: '#1e4a2c',
    text: '#d9ffe4',
    textMuted: '#83b894',
    accent: '#55ff88',
    success: '#55ff88',
    warning: '#f5ff6b',
    danger: '#ff6b6b',
    radius: 4,
  },
  holo: {
    bg: '#e9f7fb',
    bgElevated: '#f3fcff',
    panel: '#fbffff',
    panelAlt: '#e4f4f9',
    border: '#b9dbe6',
    text: '#082934',
    textMuted: '#4d7480',
    accent: '#007f9e',
    success: '#0f7a5a',
    warning: '#8a5a00',
    danger: '#b42318',
    radius: 14,
  },
  aurora: {
    bg: '#061313',
    bgElevated: '#0a1d1c',
    panel: '#0d2725',
    panelAlt: '#12332f',
    border: '#23524d',
    text: '#e9fffb',
    textMuted: '#91c6bd',
    accent: '#7dffd4',
    success: '#7dffd4',
    warning: '#ffd479',
    danger: '#ff8b9b',
    radius: 14,
  },
};

export const THEME_META = [
  { id: 'dark', name: 'Midnight', group: 'Core', mode: 'dark', description: 'Warm amber on deep charcoal.' },
  { id: 'light', name: 'Daylight', group: 'Core', mode: 'light', description: 'Soft paper light with a bronze accent.' },
  { id: 'ocean', name: 'Oceanic', group: 'Colour', mode: 'dark', description: 'Cool cyan currents and deep sea panels.' },
  { id: 'ember', name: 'Ember', group: 'Colour', mode: 'dark', description: 'Smouldering orange over dark timber.' },
  { id: 'forest', name: 'Canopy', group: 'Colour', mode: 'dark', description: 'Mossy green with a fresh mint glow.' },
  { id: 'violet', name: 'Ultraviolet', group: 'Colour', mode: 'dark', description: 'Electric violet and soft neon lilac.' },
  { id: 'rose', name: 'Rose Quartz', group: 'Colour', mode: 'light', description: 'Blush light with a deep berry accent.' },
  { id: 'sand', name: 'Solaris', group: 'Colour', mode: 'light', description: 'Sun-warmed sand with a teal counterpoint.' },
  { id: 'neon', name: 'Neon Grid', group: 'Futuristic', mode: 'dark', description: 'Cyan circuitry and a late-night grid.' },
  { id: 'synthwave', name: 'Synthwave', group: 'Futuristic', mode: 'dark', description: 'Hot magenta sunset over violet streets.' },
  { id: 'terminal', name: 'Terminal', group: 'Futuristic', mode: 'dark', description: 'Phosphor green, scanlines and hard edges.' },
  { id: 'holo', name: 'Hologram', group: 'Futuristic', mode: 'light', description: 'Icy glass light with an aqua projection.' },
  { id: 'aurora', name: 'Aurora', group: 'Futuristic', mode: 'dark', description: 'Polar teal and a drifting violet sky.' },
];

export const THEME_GROUPS = ['Core', 'Colour', 'Futuristic'];

export const TOKEN_ORDER = [
  ['bg', 'Background'],
  ['bgElevated', 'Elevated background'],
  ['panel', 'Panel'],
  ['panelAlt', 'Panel alt'],
  ['border', 'Border'],
  ['text', 'Text'],
  ['textMuted', 'Muted text'],
  ['accent', 'Accent'],
  ['success', 'Success'],
  ['warning', 'Warning'],
  ['danger', 'Danger'],
];

export function themePreset(id) {
  return THEME_PRESETS[id] || THEME_PRESETS.dark;
}

export function themeMeta(id) {
  return THEME_META.find((theme) => theme.id === id) || THEME_META[0];
}

export function applyTheme(settings, tokens) {
  const root = document.documentElement;
  const preset = themePreset(settings.theme);
  const meta = themeMeta(settings.theme);
  const merged = Object.assign({}, preset, tokens || {});
  for (const [key, cssVar] of Object.entries(TOKEN_VARS)) {
    if (key === 'radius') continue;
    if (merged[key] !== undefined) root.style.setProperty(cssVar, String(merged[key]));
  }
  const radius = Number(merged.radius);
  if (Number.isFinite(radius)) root.style.setProperty('--radius', `${radius}px`);
  root.dataset.theme = meta.mode === 'light' ? 'light' : 'dark';
  root.dataset.themeId = THEME_PRESETS[settings.theme] ? settings.theme : 'dark';
  root.dataset.density = settings.density === 'compact' ? 'compact' : 'comfortable';
  root.dataset.highContrast = settings.highContrast ? 'true' : 'false';
  root.dataset.reduceMotion = settings.reduceMotion ? 'true' : 'false';
  root.style.setProperty('--scale', String(settings.scale || 1));
  if (settings.fontFamily) root.style.setProperty('--font', `'${settings.fontFamily}', 'Segoe UI', system-ui, sans-serif`);
  if (settings.monoFamily) root.style.setProperty('--mono', `'${settings.monoFamily}', 'Cascadia Mono', monospace`);
  return merged;
}

export function effectiveTokens(settings, tokens) {
  return Object.assign({}, themePreset(settings.theme), tokens || {});
}
