/* Dashboard view: unlimited dashboards, tab switching, layout editing. */
import { h } from '../util.js';
import { App, activeDashboard, setState } from '../state.js';
import { api } from '../api.js';
import { toast, confirmDialog, openModal, field, textInput, numberInput, selectInput, emptyState } from '../ui.js';
import { createGrid } from '../grid.js';
import { openWidgetPicker } from './studio.js';

let grid = null;

export function cleanup() {
  if (grid) grid.destroy();
  grid = null;
}

function promptName(current, onSave) {
  const input = textInput(current);
  const dialog = openModal({
    title: 'Rename dashboard',
    body: h('div', { class: 'stack' }, field('Name', input)),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            const name = input.value.trim();
            if (!name) return;
            dialog.close();
            await onSave(name);
          },
        },
        'Save'
      )
    ),
  });
}

export function render(host, app) {
  if (grid) {
    grid.destroy();
    grid = null;
  }
  const dashboard = activeDashboard();
  if (!dashboard) {
    host.append(emptyState('No dashboard', 'Create one to begin.'));
    return;
  }

  const refresh = () => render(host, app);
  const persistLayout = async (widget) => {
    try {
      const state = await api.widgets.update(dashboard.id, widget.id, { x: widget.x, y: widget.y, w: widget.w, h: widget.h });
      setState(state, 'layout');
      return true;
    } catch (error) {
      toast(error.message, 'error');
      refresh();
      return false;
    }
  };

  const tabs = h('div', { class: 'dash-tabs' });
  for (const entry of App.state.dashboards) {
    tabs.append(
      h(
        'button',
        {
          class: `dash-tab ${entry.id === dashboard.id ? 'active' : ''}`,
          onclick: async () => {
            const state = await api.ui.update({ activeDashboardId: entry.id });
            App.state.ui = state;
            setState(App.state, 'dashboard-switch');
            refresh();
          },
        },
        h('span', null, entry.icon || '◇'),
        h('span', null, entry.name),
        h('span', { class: 'count' }, String(entry.widgets.length))
      )
    );
  }
  tabs.append(h('button', { class: 'dash-tab', title: 'New dashboard', onclick: () => createDashboard() }, '+ New'));

  const editLabel = App.editMode ? 'Done customizing' : 'Customize layout';
  const toolbar = h(
    'div',
    { class: 'dash-bar' },
    tabs,
    h('button', { class: `ghost ${App.editMode ? 'primary' : ''}`, title: App.editMode ? 'Finish arranging tiles' : 'Move, resize and arrange tiles', onclick: () => { App.editMode = !App.editMode; refresh(); } }, editLabel),
    h('button', { class: 'primary', onclick: () => openWidgetPicker(dashboard.id, refresh) }, 'Add widget'),
    h('button', { class: 'ghost', onclick: () => api.windows.popout(dashboard.id) }, 'Detach'),
    h('button', { class: 'ghost', onclick: () => renameDashboard(dashboard, refresh) }, 'Rename'),
    h('button', { class: 'ghost', onclick: () => cloneDashboard(dashboard, refresh) }, 'Clone'),
    h('button', { class: 'ghost', onclick: () => exportDashboard(dashboard) }, 'Export'),
    h('button', { class: 'ghost', onclick: (event) => importDashboard(event, refresh) }, 'Import'),
    App.state.dashboards.length > 1
      ? h('button', { class: 'danger', onclick: () => deleteDashboard(dashboard, refresh) }, 'Delete')
      : null
  );

  const meta = h(
    'div',
    { class: 'dash-meta' },
    h('span', null, dashboard.description || 'No description'),
    h('span', null, '·'),
    h('span', null, `${dashboard.widgets.length} widget${dashboard.widgets.length === 1 ? '' : 's'}`),
    h('span', null, '·'),
    h('span', null, App.editMode ? 'Drag a tile by its header · drag the bottom-right corner to resize · use ↦ to move it to another dashboard' : 'Turn on Customize layout to move or resize tiles, or use ↦ to move one to another dashboard'),
    h('span', null, '·'),
    h('button', { class: 'ghost small', onclick: () => app.fitToScreen() }, 'Fit to screen'),
    h('button', { class: 'ghost small', onclick: () => app.toggleFullscreen() }, 'Full screen')
  );

  const canvas = h('div', { class: 'dash-canvas' });
  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('div', null, h('h1', { class: 'page-title' }, `${dashboard.name} dashboard`), h('div', { class: 'page-sub' }, 'Live device status, controls and embedded systems'))
    ),
    toolbar,
    meta,
    canvas
  );

  grid = createGrid({
    canvas,
    dashboard,
    editMode: App.editMode,
    persist: persistLayout,
    ctx: Object.assign({}, app.widgetCtx, {
      dashboardId: dashboard.id,
      editWidget: (widget) => app.editWidget(widget, refresh),
      sizeWidget: (widget) => openTileSizePicker(widget, async (w, h) => {
        widget.w = w;
        widget.h = h;
        if (await persistLayout(widget)) refresh();
      }),
      removeWidget: (widget) => app.removeWidget(widget, refresh),
      moveWidget: (widget) => openMoveWidget(widget, dashboard, refresh),
      popoutWidget: (widget) => app.widgetCtx.popoutWidget(widget),
      addWidget: () => openWidgetPicker(dashboard.id, refresh),
    }),
  });
  return cleanup;
}

function openTileSizePicker(widget, onApply) {
  let selected = { w: widget.w, h: widget.h };
  const presets = (App.catalog && App.catalog.tileSizes) || [];
  const widthInput = numberInput(widget.w, { min: 2, max: 12, step: 1, 'aria-label': 'Tile width in columns' });
  const heightInput = numberInput(widget.h, { min: 2, max: 30, step: 1, 'aria-label': 'Tile height in rows' });
  const presetHost = h('div', { class: 'tile-size-grid' });
  const sync = () => {
    const w = Number(widthInput.value);
    const h2 = Number(heightInput.value);
    for (const button of presetHost.querySelectorAll('[data-size-preset]')) {
      button.classList.toggle('active', Number(button.dataset.w) === w && Number(button.dataset.h) === h2);
    }
  };
  for (const preset of presets) {
    presetHost.append(
      h(
        'button',
        {
          type: 'button',
          class: 'tile-size-btn',
          dataset: { sizePreset: preset.id, w: String(preset.w), h: String(preset.h) },
          onclick: () => {
            selected = { w: preset.w, h: preset.h };
            widthInput.value = String(selected.w);
            heightInput.value = String(selected.h);
            sync();
          },
        },
        h('strong', null, preset.label),
        h('span', { class: 'size-dims' }, `${preset.w} × ${preset.h}`),
        preset.hint ? h('span', { class: 'hint' }, preset.hint) : null
      )
    );
  }
  widthInput.addEventListener('input', sync);
  heightInput.addEventListener('input', sync);
  sync();
  const dialog = openModal({
    title: `Tile size · ${widget.title || widget.kind}`,
    body: h(
      'div',
      { class: 'stack' },
      h('div', { class: 'hint' }, 'Pick a preset or enter an exact size. The other tiles flow around the new size.'),
      presetHost,
      h('div', { class: 'field-grid' },
        field('Width (columns)', widthInput, '2–12'),
        field('Height (rows)', heightInput, '2–30')
      )
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'primary',
          onclick: () => {
            const w = Math.max(2, Math.min(12, Math.round(Number(widthInput.value) || selected.w)));
            const h2 = Math.max(2, Math.min(30, Math.round(Number(heightInput.value) || selected.h)));
            dialog.close();
            onApply(w, h2);
          },
        },
        'Apply size'
      )
    ),
  });
}

function openMoveWidget(widget, dashboard, refresh) {
  const destinations = App.state.dashboards.filter((entry) => entry.id !== dashboard.id);
  if (!destinations.length) {
    toast('Create another dashboard before moving this widget', 'warn');
    return;
  }
  const destination = selectInput(
    destinations[0].id,
    destinations.map((entry) => ({
      value: entry.id,
      label: `${entry.icon || '◇'} ${entry.name} (${entry.widgets.length} widget${entry.widgets.length === 1 ? '' : 's'})`,
    })),
    { 'aria-label': 'Destination dashboard' }
  );
  const dialog = openModal({
    title: `Move “${widget.title || widget.kind}”`,
    body: h(
      'div',
      { class: 'stack' },
      h('p', { class: 'hint' }, 'The widget keeps its device, configuration and size. Helios places it in the first free space on the destination dashboard.'),
      field('Destination dashboard', destination)
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            const targetId = destination.value;
            const target = App.state.dashboards.find((entry) => entry.id === targetId);
            if (!target) return;
            try {
              const state = await api.widgets.move(dashboard.id, widget.id, targetId);
              setState(state, 'widget-move');
              dialog.close();
              toast(`Moved “${widget.title || widget.kind}” to ${target.name}`, 'ok');
              refresh();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        'Move widget'
      )
    ),
  });
}

async function createDashboard() {
  try {
    const state = await api.dashboards.create({ name: 'New dashboard' });
    setState(state, 'dashboard-create');
    document.dispatchEvent(new CustomEvent('helios:rerender'));
  } catch (error) {
    toast(error.message, 'error');
  }
}

function renameDashboard(dashboard, refresh) {
  promptName(dashboard.name, async (name) => {
    const state = await api.dashboards.update(dashboard.id, { name });
    setState(state, 'dashboard-rename');
    refresh();
  });
}

async function cloneDashboard(dashboard, refresh) {
  try {
    const state = await api.dashboards.create({ name: `${dashboard.name} copy`, cloneOf: dashboard.id, icon: dashboard.icon });
    setState(state, 'dashboard-clone');
    refresh();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function deleteDashboard(dashboard, refresh) {
  const confirmed = await confirmDialog(`Delete “${dashboard.name}” and its widgets? A rollback point is kept.`);
  if (!confirmed) return;
  try {
    const state = await api.dashboards.remove(dashboard.id);
    setState(state, 'dashboard-delete');
    refresh();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function exportDashboard(dashboard) {
  try {
    const result = await api.dashboards.export(dashboard.id);
    toast(`Exported to ${result.file}`, 'ok');
  } catch (error) {
    toast(error.message, 'error');
  }
}

function importDashboard(event, refresh) {
  void event;
  const input = h('input', { type: 'file', accept: '.json,application/json' });
  const textarea = h('textarea', { placeholder: '…or paste a dashboard JSON here' });
  const dialog = openModal({
    title: 'Import dashboard',
    body: h(
      'div',
      { class: 'stack' },
      field('Dashboard file', input, 'Files exported from Helios contain no device bindings.'),
      field('Or paste JSON', textarea)
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            try {
              let bundle = null;
              if (input.files && input.files[0]) {
                bundle = JSON.parse(await input.files[0].text());
              } else if (textarea.value.trim()) {
                bundle = JSON.parse(textarea.value);
              }
              if (!bundle) throw new Error('Choose a file or paste JSON');
              const state = await api.dashboards.import(bundle);
              setState(state, 'dashboard-import');
              dialog.close();
              toast('Dashboard imported', 'ok');
              refresh();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        'Import'
      )
    ),
  });
}
