/* Dashboard grid: 12 columns, drag to move, corner handle to resize.
   Positions are persisted through the caller's `persist` callback, which
   writes to the main-process store. */
import { h } from './util.js';
import { renderBody } from './widgets.js';

export function createGrid(options) {
  const { canvas, dashboard, ctx, persist } = options;
  const instances = new Map();
  let editMode = Boolean(ctx.editMode);

  function geometry() {
    const style = getComputedStyle(canvas);
    const gap = parseFloat(style.gap) || 12;
    const rowH = parseFloat(style.gridAutoRows) || 64;
    const width = canvas.clientWidth - gap * 11;
    return { column: Math.max(24, width / 12), row: rowH, gap };
  }

  function applyBox(el, widget) {
    el.style.gridColumn = `${widget.x + 1} / span ${widget.w}`;
    el.style.gridRow = `${widget.y + 1} / span ${widget.h}`;
  }

  function mountWidget(widget) {
    const card = h('article', { class: 'widget', dataset: { widgetId: widget.id } });
    const tools = h('div', { class: 'widget-tools' });
    const isEmbed = widget.kind === 'embed';
    if (!isEmbed) {
      tools.append(
        h('button', { class: 'icon-btn', title: 'Configure widget', onclick: () => ctx.editWidget(widget) }, '✎'),
        h('button', { class: 'icon-btn', title: 'Tile size presets', onclick: () => ctx.sizeWidget(widget) }, '▦'),
        h('button', { class: 'icon-btn', title: 'Move to another dashboard', onclick: () => ctx.moveWidget(widget) }, '↦'),
        h('button', { class: 'icon-btn', title: 'Open as a detached panel', onclick: () => ctx.popoutWidget(widget) }, '⧉'),
        h('button', { class: 'icon-btn', title: 'Remove widget', onclick: () => ctx.removeWidget(widget) }, '✕')
      );
    }
    const body = h('div', { class: 'widget-body' });
    const head = h(
      'div',
      { class: 'widget-head', title: 'Drag to move tile' },
      editMode ? h('span', { class: 'widget-grip', title: 'Drag to move', 'aria-hidden': 'true' }, '⠿') : null,
      h('span', { class: 'widget-title' }, widget.title || widget.kind),
      editMode ? h('span', { class: 'widget-size', title: 'Current tile size' }, `${widget.w}×${widget.h}`) : null,
      tools
    );
    card.append(head, body);
    const instance = renderBody(widget.kind, body, widget, ctx);
    body.append(instance.el);
    if (editMode) card.classList.add('editing');
    card.append(h('div', { class: 'widget-resize', title: 'Drag to resize' }));
    applyBox(card, widget);
    if (editMode) card.style.cursor = 'default';
    instances.set(widget.id, { card, instance, widget });

    attachDrag(card, head, widget);
    const handle = card.querySelector('.widget-resize');
    if (handle) attachResize(card, handle, widget);
    return card;
  }

  function attachDrag(card, head, widget) {
    head.addEventListener('pointerdown', (event) => {
      if (event.target.closest('button')) return;
      event.preventDefault();
      const start = { x: event.clientX, y: event.clientY, wx: widget.x, wy: widget.y };
      const { column, row, gap } = geometry();
      card.classList.add('dragging');
      canvas.classList.add('dragging');
      head.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const dx = Math.round((moveEvent.clientX - start.x) / (column + gap));
        const dy = Math.round((moveEvent.clientY - start.y) / (row + gap));
        const x = Math.max(0, Math.min(12 - widget.w, start.wx + dx));
        const y = Math.max(0, start.wy + dy);
        card.style.gridColumn = `${x + 1} / span ${widget.w}`;
        card.style.gridRow = `${y + 1} / span ${widget.h}`;
      };
      const up = async (upEvent) => {
        head.removeEventListener('pointermove', move);
        head.removeEventListener('pointerup', up);
        head.removeEventListener('pointercancel', up);
        card.classList.remove('dragging');
        canvas.classList.remove('dragging');
        const dx = Math.round((upEvent.clientX - start.x) / (column + gap));
        const dy = Math.round((upEvent.clientY - start.y) / (row + gap));
        const x = Math.max(0, Math.min(12 - widget.w, start.wx + dx));
        const y = Math.max(0, start.wy + dy);
        if (x !== widget.x || y !== widget.y) {
          widget.x = x;
          widget.y = y;
          await persist(widget);
        } else {
          applyBox(card, widget);
        }
      };
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up);
      head.addEventListener('pointercancel', up);
    });
  }

  function attachResize(card, handle, widget) {
    handle.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const start = { x: event.clientX, y: event.clientY, w: widget.w, h: widget.h };
      const { column, row, gap } = geometry();
      card.classList.add('dragging');
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const dw = Math.round((moveEvent.clientX - start.x) / (column + gap));
        const dh = Math.round((moveEvent.clientY - start.y) / (row + gap));
        const w = Math.max(2, Math.min(12 - widget.x, start.w + dw));
        const height = Math.max(2, Math.min(30, start.h + dh));
        card.style.gridColumn = `${widget.x + 1} / span ${w}`;
        card.style.gridRow = `${widget.y + 1} / span ${height}`;
        const badge = card.querySelector('.widget-size');
        if (badge) badge.textContent = `${w}×${height}`;
      };
      const up = async (upEvent) => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        card.classList.remove('dragging');
        const dw = Math.round((upEvent.clientX - start.x) / (column + gap));
        const dh = Math.round((upEvent.clientY - start.y) / (row + gap));
        const w = Math.max(2, Math.min(12 - widget.x, start.w + dw));
        const height = Math.max(2, Math.min(30, start.h + dh));
        if (w !== widget.w || height !== widget.h) {
          widget.w = w;
          widget.h = height;
          await persist(widget);
        } else {
          applyBox(card, widget);
        }
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  }

  function render() {
    destroy();
    const widgets = dashboard.widgets || [];
    if (!widgets.length) {
      canvas.classList.remove('dash-canvas');
      canvas.append(
        h(
          'div',
          { class: 'empty', style: { 'grid-column': '1 / -1', 'grid-row': '1 / span 3' } },
          h('strong', null, 'This dashboard is empty'),
          h('div', null, 'Add a widget, or turn on Customize layout to arrange tiles.'),
          h('button', { class: 'primary', style: { 'margin-top': '8px' }, onclick: () => ctx.addWidget() }, 'Add a widget')
        )
      );
      return;
    }
    canvas.classList.add('dash-canvas');
    canvas.classList.toggle('editing', editMode);
    for (const widget of widgets) canvas.append(mountWidget(widget));
  }

  function destroy() {
    for (const { instance } of instances.values()) {
      if (instance && instance.destroy) instance.destroy();
    }
    instances.clear();
    canvas.replaceChildren();
  }

  function setEditMode(value) {
    const next = Boolean(value);
    if (next === editMode) return;
    editMode = next;
    render();
  }

  render();
  return { render, destroy, setEditMode, reload: render };
}
