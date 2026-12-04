/* Time charts with an axis you can read.
   The sparkline in a tile shows a shape; this chart labels it: the y axis
   carries the unit, the x axis carries the date and time of each run, every
   point answers on hover, and a new day is marked with a line. */
import { h, formatNumber } from './util.js';

const NS = 'http://www.w3.org/2000/svg';

function svgEl(name, attrs) {
  const node = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, String(value));
  return node;
}

function shortDate(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
}

function shortTime(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function whenText(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return String(at || '');
  return date.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function dayKey(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function valueOf(row, entry) {
  const value = row[entry.key];
  if (!Number.isFinite(value)) return null;
  return value * (Number.isFinite(entry.scale) ? entry.scale : 1);
}

/**
 * A labelled multi-series line chart over time.
 * points: [{ at, ...values }] oldest first
 * options: { series: [{ key, label, color, scale }], unit, digits, zero, label, empty }
 */
export function timeChart(points, options) {
  const opts = options || {};
  const series = (opts.series || []).filter((entry) => entry && entry.key);
  const rows = (points || []).filter((row) => row && row.at);
  const usable = rows.filter((row) => series.some((entry) => valueOf(row, entry) !== null));
  const unit = opts.unit ? ` ${opts.unit}` : '';
  const digits = Number.isFinite(opts.digits) ? opts.digits : 0;

  if (!series.length || !usable.length) {
    return h('div', { class: 'hint' }, opts.empty || 'No figures to plot yet.');
  }

  const width = 820;
  const height = 210;
  const pad = { left: 60, right: 22, top: 18, bottom: 46 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const values = [];
  for (const row of usable) {
    for (const entry of series) {
      const value = valueOf(row, entry);
      if (value !== null) values.push(value);
    }
  }
  let min = opts.zero === false ? Math.min(...values) : 0;
  let max = Math.max(...values);
  if (!Number.isFinite(min)) min = 0;
  if (max <= min) max = min + 1;
  max += (max - min) * 0.06;

  const xAt = (index) => pad.left + (usable.length === 1 ? plotW / 2 : (index / (usable.length - 1)) * plotW);
  const yAt = (value) => pad.top + plotH - ((value - min) / (max - min)) * plotH;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'chart-time',
    role: 'img',
    'aria-label': opts.label || 'Trend over time',
  });

  /* Horizontal grid and the unit on the y axis. */
  const ticks = 4;
  for (let step = 0; step <= ticks; step += 1) {
    const value = min + ((max - min) * step) / ticks;
    const y = yAt(value);
    svg.append(svgEl('line', { x1: pad.left, x2: pad.left + plotW, y1: y, y2: y, class: 'chart-grid' }));
    const label = svgEl('text', {
      x: pad.left - 8,
      y: y + 3.5,
      class: 'chart-axis-label',
      'text-anchor': 'end',
    });
    label.textContent = `${formatNumber(value, digits)}${unit}`;
    svg.append(label);
  }

  /* Date and time under the axis, so a point can be placed in the day. */
  const positions = new Set([0, usable.length - 1]);
  const wanted = Math.min(6, usable.length);
  for (let step = 1; step < wanted - 1; step += 1) {
    positions.add(Math.round((step / (wanted - 1)) * (usable.length - 1)));
  }
  for (const index of [...positions].sort((a, b) => a - b)) {
    const x = xAt(index);
    const date = svgEl('text', { x, y: height - 26, class: 'chart-axis-label', 'text-anchor': 'middle' });
    date.textContent = shortDate(usable[index].at);
    svg.append(date);
    const time = svgEl('text', { x, y: height - 11, class: 'chart-axis-strong', 'text-anchor': 'middle' });
    time.textContent = shortTime(usable[index].at);
    svg.append(time);
  }

  /* A new day gets a line so a long run of samples stays readable. */
  for (let index = 1; index < usable.length; index += 1) {
    if (dayKey(usable[index - 1].at) === dayKey(usable[index].at)) continue;
    const x = (xAt(index - 1) + xAt(index)) / 2;
    svg.append(svgEl('line', { x1: x, x2: x, y1: pad.top, y2: pad.top + plotH, class: 'chart-day-line' }));
  }

  const legend = h('div', { class: 'chart-legend' });

  for (const entry of series) {
    const color = entry.color || '#4f9cff';
    const plotted = usable.map((row, index) => ({ x: xAt(index), y: valueOf(row, entry), row }));
    const visible = plotted.filter((point) => point.y !== null);
    if (visible.length) {
      const path = visible
        .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)},${yAt(point.y).toFixed(1)}`)
        .join(' ');
      svg.append(
        svgEl('path', {
          d: path,
          fill: 'none',
          stroke: color,
          'stroke-width': 2,
          'stroke-linejoin': 'round',
          'stroke-linecap': 'round',
        })
      );
    }
    for (const point of visible) {
      const circle = svgEl('circle', { cx: point.x.toFixed(1), cy: yAt(point.y).toFixed(1), r: 2.6, fill: color, class: 'chart-point' });
      const title = svgEl('title');
      title.textContent = `${whenText(point.row.at)} — ${entry.label}: ${formatNumber(point.y, digits)}${unit}${
        point.row.phase ? ` · ${point.row.phase}` : ''
      }`;
      circle.append(title);
      svg.append(circle);
    }
    /* Write the latest reading at the end of its line. */
    const last = visible[visible.length - 1];
    if (last) {
      const rightSide = last.x > width - 70;
      const badge = svgEl('text', {
        x: rightSide ? last.x - 7 : last.x + 7,
        y: yAt(last.y) - 6,
        fill: color,
        class: 'chart-last',
        'text-anchor': rightSide ? 'end' : 'start',
      });
      badge.textContent = `${formatNumber(last.y, digits)}${unit}`;
      svg.append(badge);
    }
    legend.append(
      h(
        'span',
        { class: 'chart-legend-item' },
        h('span', { class: 'chart-swatch', style: { background: color } }),
        `${entry.label}`
      )
    );
  }

  return h('div', { class: 'stack', style: { gap: '7px' } }, h('div', { class: 'chart-frame' }, svg), legend);
}
