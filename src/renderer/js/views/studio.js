/* Widget Studio: visual widget designer with live preview, templates and an
   AI drafting assist. No source code is required to build a widget. */
import { h, clear, debounce } from '../util.js';
import { App, setState, activeDashboard } from '../state.js';
import { api } from '../api.js';
import { toast, openModal, field, textInput, numberInput, selectInput, checkbox, emptyState } from '../ui.js';
import { renderBody } from '../widgets.js';

let previewInstance = null;

function applyPreviewSize(card, widget) {
  card.style.gridColumn = `1 / span ${Math.max(2, Math.min(12, widget.w || 3))}`;
  card.style.gridRow = `1 / span ${Math.max(2, Math.min(8, widget.h || 3))}`;
}

export function cleanup() {
  if (previewInstance && previewInstance.destroy) previewInstance.destroy();
  previewInstance = null;
}

/**
 * Build a widget form bound to `draft`. Returns { node, read, refresh }.
 */
export function widgetForm(draft, options) {
  const opts = options || {};
  let kind = draft.kind || 'label';
  let config = Object.assign({}, draft.config || {});
  const widgetId = draft.id;
  const size = { w: draft.w || 3, h: draft.h || 3 };

  const kindSelect = selectInput(
    kind,
    App.catalog.widgetKinds.map((entry) => ({ value: entry.id, label: `${entry.label} — ${entry.group}` })),
    { onchange: () => { kind = kindSelect.value; config = Object.assign({}, defaultsFor(kind), config); buildFields(); notifyChange(); } }
  );
  const titleInput = textInput(draft.title || '');
  const deviceSelect = selectInput(
    draft.deviceId || '',
    [{ value: '', label: 'No device (data source widget)' }].concat(App.state.devices.map((device) => ({ value: device.id, label: `${device.name} · ${device.type}` }))),
    { onchange: () => notifyChange() }
  );
  const widthInput = numberInput(size.w, { min: 2, max: 12, step: 1, 'aria-label': 'Tile width in columns' });
  const heightInput = numberInput(size.h, { min: 2, max: 30, step: 1, 'aria-label': 'Tile height in rows' });
  const sizePresetHost = h('div', { class: 'tile-size-grid' });
  const sizePresets = (App.catalog && App.catalog.tileSizes) || [];

  function syncPresetSelection() {
    const w = Number(widthInput.value);
    const h2 = Number(heightInput.value);
    for (const button of sizePresetHost.querySelectorAll('[data-size-preset]')) {
      button.classList.toggle('active', Number(button.dataset.w) === w && Number(button.dataset.h) === h2);
    }
  }

  function applySizePreset(preset) {
    widthInput.value = String(preset.w);
    heightInput.value = String(preset.h);
    syncPresetSelection();
    notifyChange();
  }

  for (const preset of sizePresets) {
    sizePresetHost.append(
      h(
        'button',
        {
          type: 'button',
          class: 'tile-size-btn',
          dataset: { sizePreset: preset.id, w: String(preset.w), h: String(preset.h) },
          onclick: () => applySizePreset(preset),
        },
        h('strong', null, preset.label),
        h('span', { class: 'size-dims' }, `${preset.w} × ${preset.h}`),
        preset.hint ? h('span', { class: 'hint' }, preset.hint) : null
      )
    );
  }
  widthInput.addEventListener('input', () => { syncPresetSelection(); notifyChange(); });
  heightInput.addEventListener('input', () => { syncPresetSelection(); notifyChange(); });
  syncPresetSelection();
  const fieldsHost = h('div', { class: 'field-grid' });
  const hintHost = h('div', { class: 'hint' });

  function defaultsFor(kindId) {
    const meta = App.catalog.widgetKinds.find((entry) => entry.id === kindId);
    const output = {};
    for (const entry of (meta && meta.fields) || []) if (entry.default !== undefined) output[entry.key] = entry.default;
    return output;
  }

  function fieldControl(entry) {
    const value = config[entry.key] !== undefined ? config[entry.key] : entry.default;
    const key = entry.key;
    const bind = (node) => {
      node.dataset.configKey = key;
      node.dataset.configType = entry.type;
      node.addEventListener('input', notifyChange);
      node.addEventListener('change', notifyChange);
      return node;
    };
    if (entry.type === 'boolean') {
      const check = checkbox(Boolean(value), '');
      check.input.dataset.configKey = key;
      check.input.dataset.configType = 'boolean';
      check.input.addEventListener('change', notifyChange);
      check.node.querySelector('label')?.remove();
      return h('div', { class: 'field' }, h('label', null, entry.label), check.node, entry.help ? h('div', { class: 'hint' }, entry.help) : null);
    }
    if (entry.type === 'select') {
      return field(entry.label, bind(selectInput(value, entry.options || [])), entry.help);
    }
    if (entry.type === 'number') {
      return field(entry.label, bind(numberInput(value, { min: entry.min, max: entry.max, step: entry.step || 'any' })), entry.help);
    }
    if (entry.type === 'textarea') {
      return field(entry.label, bind(h('textarea', { placeholder: entry.placeholder || '' }, value === undefined ? '' : value)), entry.help);
    }
    return field(entry.label, bind(textInput(value, { placeholder: entry.placeholder || '' })), entry.help);
  }

  function buildFields() {
    const meta = App.catalog.widgetKinds.find((entry) => entry.id === kind);
    clear(fieldsHost);
    for (const entry of (meta && meta.fields) || []) fieldsHost.append(fieldControl(entry));
    if (!meta || !meta.fields.length) fieldsHost.append(h('div', { class: 'hint' }, 'This widget type has no settings.'));
    hintHost.textContent = meta ? meta.description : '';
  }

  function read() {
    const next = {};
    for (const node of fieldsHost.querySelectorAll('[data-config-key]')) {
      const key = node.dataset.configKey;
      const type = node.dataset.configType;
      if (type === 'boolean') next[key] = node.checked;
      else if (type === 'number') next[key] = node.value === '' ? undefined : Number(node.value);
      else next[key] = node.value;
    }
    const w = Math.max(2, Math.min(12, Math.round(Number(widthInput.value) || 3)));
    const h2 = Math.max(2, Math.min(30, Math.round(Number(heightInput.value) || 3)));
    return {
      id: widgetId,
      kind,
      title: titleInput.value.trim() || (App.catalog.widgetKinds.find((entry) => entry.id === kind) || {}).label || 'Widget',
      deviceId: deviceSelect.value,
      x: draft.x || 0,
      y: draft.y || 0,
      w: w || 3,
      h: h2 || 3,
      config: next,
    };
  }

  const changeHandlers = new Set();
  function notifyChange() {
    const widget = read();
    for (const handler of changeHandlers) handler(widget);
  }

  const node = h(
    'div',
    { class: 'studio-form' },
    field('Widget type', kindSelect),
    field('Title', titleInput),
    field('Bound device', deviceSelect, 'Required for device, camera, media and thermostat widgets.'),
    h('div', { class: 'section-title' }, 'Tile size'),
    sizePresetHost,
    h('div', { class: 'field-grid' },
      field('Width (columns)', widthInput, '2–12 columns'),
      field('Height (rows)', heightInput, '2–30 rows')
    ),
    h('div', { class: 'section-title', style: { 'margin-top': '6px' } }, 'Data & appearance'),
    fieldsHost,
    hintHost
  );

  buildFields();
  void opts;
  return { node, read, refresh: buildFields, onChange: (fn) => changeHandlers.add(fn) };
}

export function openWidgetEditor(widget, onSave, dashboardId) {
  const form = widgetForm(widget);
  const previewHost = h('div', { class: 'studio-preview' });

  const updatePreview = debounce(() => {
    const next = form.read();
    if (previewInstance && previewInstance.destroy) previewInstance.destroy();
    clear(previewHost);
    const card = h('article', { class: 'widget' }, h('div', { class: 'widget-head' }, h('span', { class: 'widget-title' }, next.title)), h('div', { class: 'widget-body' }));
    applyPreviewSize(card, next);
    const instance = renderBody(next.kind, card.querySelector('.widget-body'), next, App.widgetCtx);
    card.querySelector('.widget-body').append(instance.el);
    previewHost.append(card);
    previewInstance = instance;
  }, 250);

  form.onChange(updatePreview);

  const dialog = openModal({
    title: widget && widget.id ? 'Edit widget' : 'New widget',
    wide: true,
    body: h('div', { class: 'studio' }, form.node, h('div', { class: 'stack' }, h('div', { class: 'section-title' }, 'Live preview'), previewHost, h('div', { class: 'hint' }, 'Preview uses live data where the source is configured.'))),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      h(
        'button',
        {
          class: 'ghost',
          onclick: async () => {
            try {
              const next = form.read();
              await api.templates.save(next.title, next);
              toast('Saved as a template', 'ok');
              dialog.close();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        'Save as template'
      ),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            try {
              const next = form.read();
              const target = dashboardId || (activeDashboard() || {}).id;
              if (!target) throw new Error('No dashboard selected');
              const state = widget && widget.id
                ? await api.widgets.update(target, widget.id, next)
                : await api.widgets.add(target, next);
              setState(state, 'widget-save');
              dialog.close();
              toast(widget && widget.id ? 'Widget updated' : 'Widget added', 'ok');
              if (onSave) onSave();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        widget && widget.id ? 'Save widget' : 'Add to dashboard'
      )
    ),
    onClose: () => {
      if (previewInstance && previewInstance.destroy) previewInstance.destroy();
      previewInstance = null;
    },
  });

  updatePreview();
  setTimeout(updatePreview, 60);
}

export function openWidgetPicker(dashboardId, onDone) {
  const gallery = h('div', { class: 'grid-2' });
  for (const kind of App.catalog.widgetKinds) {
    gallery.append(
      h(
        'button',
        {
          class: 'plugin-card',
          style: { 'text-align': 'left', cursor: 'pointer' },
          onclick: () => {
            dialog.close();
            openWidgetEditor({ kind: kind.id, title: kind.label, config: {} }, onDone, dashboardId);
          },
        },
        h('h3', null, kind.label, h('span', { class: 'cap' }, kind.group)),
        h('div', { class: 'hint' }, kind.description)
      )
    );
  }
  const dialog = openModal({
    title: 'Add a widget',
    wide: true,
    body: h('div', { class: 'stack' }, h('div', { class: 'hint' }, 'Pick a type. Everything after this point is point-and-click — no code.'), gallery),
    footer: h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Close'),
  });
}

export function render(host, app) {
  const description = h('textarea', { placeholder: 'e.g. “show the front door camera and a graph of solar output from http://192.168.1.60/api/live”' });
  const previewHost = h('div', { class: 'studio-preview' });
  const formHost = h('div');
  const templatesHost = h('div', { class: 'stack' });

  const draft = { kind: 'label', config: {}, w: 3, h: 2 };
  const form = widgetForm(draft);
  formHost.append(form.node);

  const updatePreview = debounce(() => {
    const next = form.read();
    if (previewInstance && previewInstance.destroy) previewInstance.destroy();
    clear(previewHost);
    const card = h('article', { class: 'widget' }, h('div', { class: 'widget-head' }, h('span', { class: 'widget-title' }, next.title)), h('div', { class: 'widget-body' }));
    applyPreviewSize(card, next);
    const instance = renderBody(next.kind, card.querySelector('.widget-body'), next, App.widgetCtx);
    card.querySelector('.widget-body').append(instance.el);
    previewHost.append(card);
    previewInstance = instance;
  }, 220);
  form.onChange(updatePreview);

  const renderTemplates = () => {
    templatesHost.replaceChildren();
    if (!App.state.widgetTemplates.length) {
      templatesHost.append(h('div', { class: 'hint' }, 'No saved templates yet. Build a widget and choose “Save as template”.'));
      return;
    }
    for (const template of App.state.widgetTemplates) {
      templatesHost.append(
        h(
          'div',
          { class: 'plugin-card' },
          h('h3', null, template.name, h('span', { class: 'cap' }, template.widget.kind)),
          h(
            'div',
            { class: 'widget-actions' },
            h(
              'button',
              {
                class: 'mini-btn',
                onclick: () => {
                  const target = (activeDashboard() || {}).id;
                  openWidgetEditor(Object.assign({}, template.widget, { id: undefined }), () => app.reload(), target);
                },
              },
              'Use'
            ),
            h(
              'button',
              {
                class: 'mini-btn',
                onclick: async () => {
                  try {
                    const list = await api.templates.remove(template.id);
                    App.state.widgetTemplates = list;
                    renderTemplates();
                    toast('Template deleted');
                  } catch (error) {
                    toast(error.message, 'error');
                  }
                },
              },
              'Delete'
            )
          )
        )
      );
    }
  };

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('div', null, h('h1', { class: 'page-title' }, 'Widget Studio'), h('div', { class: 'page-sub' }, 'Design widgets from web pages, APIs, JSON, MQTT and WebSocket feeds — without writing code'))
    ),
    h(
      'div',
      { class: 'panel', style: { 'margin-bottom': '14px' } },
      h('div', { class: 'panel-head' }, h('h2', null, 'Draft with Helios AI')),
      h(
        'div',
        { class: 'panel-body stack' },
        description,
        h(
          'div',
          { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap' } },
          h(
            'button',
            {
              class: 'primary',
              onclick: async () => {
                if (!description.value.trim()) return toast('Describe the widget first', 'error');
                try {
                  const proposal = await api.ai.proposeWidget(description.value);
                  const widget = Object.assign({}, proposal.widget, { id: undefined });
                  openWidgetEditor(widget, () => app.reload(), (activeDashboard() || {}).id);
                  toast(proposal.explanation, 'ok');
                } catch (error) {
                  toast(error.message, 'error');
                }
              },
            },
            'Draft widget'
          ),
          h(
            'button',
            {
              class: 'ghost',
              onclick: async () => {
                try {
                  const status = await api.ai.status();
                  App.ai = status;
                  toast(status.reachable ? `Local model ready: ${status.model} (${status.models.length} installed)` : `Local AI offline — ${status.detail || 'start Ollama'}`, status.reachable ? 'ok' : 'error');
                } catch (error) {
                  toast(error.message, 'error');
                }
              },
            },
            'Check local model'
          )
        ),
        h('div', { class: 'hint' }, 'Drafting is deterministic and local: Helios maps your description to a widget schema, then you refine every field below.')
      )
    ),
    h('div', { class: 'studio' }, formHost, h('div', { class: 'stack' }, h('div', { class: 'section-title' }, 'Preview'), previewHost)),
    h(
      'div',
      { class: 'panel', style: { 'margin-top': '14px' } },
      h('div', { class: 'panel-head' }, h('h2', null, 'Saved templates')),
      h('div', { class: 'panel-body' }, templatesHost)
    )
  );
  renderTemplates();
  updatePreview();
  return cleanup;
}
