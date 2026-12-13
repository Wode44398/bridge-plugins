// Pure native SVG Space Lens visualizers (CleanMyMac Bubble Packing + Squarified Treemap)
// Zero external dependencies (100% Bridge CSP sandbox compliant)

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}, text = null) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) n.setAttribute(k, String(v));
  }
  if (text !== null) n.textContent = text;
  return n;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

export function paletteFor(item) {
  if (item.hardLocked) {
    return {
      stroke: '#64748b',
      fillA: 'rgba(100, 116, 139, 0.24)',
      fillB: 'rgba(71, 85, 105, 0.42)',
      solid: '#64748b',
      dash: '4 3',
    };
  }
  if (item.protection?.locked) {
    return {
      stroke: '#8b5cf6',
      fillA: 'rgba(167, 139, 250, 0.26)',
      fillB: 'rgba(124, 58, 237, 0.46)',
      solid: '#8b5cf6',
      dash: '5 3',
    };
  }
  if (item.tier === 'safe') {
    return {
      stroke: '#10b981',
      fillA: 'rgba(52, 211, 153, 0.28)',
      fillB: 'rgba(5, 150, 105, 0.48)',
      solid: '#10b981',
      dash: '',
    };
  }
  if (item.tier === 'review') {
    return {
      stroke: '#f59e0b',
      fillA: 'rgba(251, 191, 36, 0.28)',
      fillB: 'rgba(217, 119, 6, 0.48)',
      solid: '#f59e0b',
      dash: '',
    };
  }
  return {
    stroke: '#3b82f6',
    fillA: 'rgba(96, 165, 250, 0.24)',
    fillB: 'rgba(37, 99, 235, 0.44)',
    solid: '#3b82f6',
    dash: '',
  };
}

function truncateLabel(str, maxChars) {
  const s = String(str || '');
  if (s.length <= maxChars) return s;
  if (maxChars <= 3) return s.slice(0, maxChars);
  return s.slice(0, maxChars - 1) + '…';
}

// Deterministic circle packing (CleanMyMac Space Lens aesthetic)
function packCircles(items, width, height) {
  const maxItems = items.slice(0, 42);
  if (maxItems.length === 0) return [];

  const maxBytes = Math.max(1, maxItems[0].size || 1);
  // Hybrid sqrt scaling keeps large items dominant while small items stay clickable
  const rawRadii = maxItems.map((it) => {
    const ratio = Math.max(0.002, (it.size || 0) / maxBytes);
    return 18 + Math.pow(ratio, 0.42) * 78;
  });

  const placed = [];
  const gap = 5;

  for (let i = 0; i < maxItems.length; i++) {
    const r = rawRadii[i];
    if (i === 0) {
      placed.push({ item: maxItems[i], x: 0, y: 0, r });
      continue;
    }

    let bestX = 0;
    let bestY = 0;
    let bestDist = Infinity;

    // Golden-angle spiral search around origin for compact organic cluster
    const angleOffset = i * 2.3999632297;
    let found = false;
    for (let step = 0; step < 360; step++) {
      const dist = (placed[0].r + r + gap) * 0.4 + step * 3.2;
      const angle = angleOffset + step * 0.42;
      const cx = Math.cos(angle) * dist;
      const cy = Math.sin(angle) * dist * 0.78; // slightly elliptical to fit landscape stage

      let overlap = false;
      for (let j = 0; j < placed.length; j++) {
        const p = placed[j];
        const dx = cx - p.x;
        const dy = cy - p.y;
        const minD = r + p.r + gap;
        if (dx * dx + dy * dy < minD * minD) {
          overlap = true;
          break;
        }
      }
      if (!overlap) {
        const d2 = cx * cx + cy * cy * 1.25;
        if (d2 < bestDist) {
          bestDist = d2;
          bestX = cx;
          bestY = cy;
          found = true;
          if (step > 40) break;
        }
      }
    }
    if (!found) {
      bestX = Math.cos(angleOffset) * 260;
      bestY = Math.sin(angleOffset) * 180;
    }
    placed.push({ item: maxItems[i], x: bestX, y: bestY, r });
  }

  // Fit bounding box cleanly into viewport with padding
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const c of placed) {
    if (c.x - c.r < minX) minX = c.x - c.r;
    if (c.x + c.r > maxX) maxX = c.x + c.r;
    if (c.y - c.r < minY) minY = c.y - c.r;
    if (c.y + c.r > maxY) maxY = c.y + c.r;
  }

  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const pad = 22;
  const scale = Math.min((width - pad * 2) / bw, (height - pad * 2) / bh, 1.35);
  const cxMid = (minX + maxX) / 2;
  const cyMid = (minY + maxY) / 2;

  return placed.map((c) => ({
    item: c.item,
    x: width / 2 + (c.x - cxMid) * scale,
    y: height / 2 + (c.y - cyMid) * scale,
    r: Math.max(12, c.r * scale),
  }));
}

// Squarified Treemap layout
function computeTreemap(items, width, height) {
  const pad = 10;
  const list = items.filter((it) => (it.size || 0) > 0).slice(0, 60);
  if (list.length === 0) return [];

  const total = list.reduce((s, it) => s + (it.size || 1), 0);
  const innerW = Math.max(10, width - pad * 2);
  const innerH = Math.max(10, height - pad * 2);
  const totalArea = innerW * innerH;

  const nodes = list.map((item) => ({
    item,
    area: Math.max(1, ((item.size || 1) / total) * totalArea),
  }));

  const rects = [];
  let rx = pad;
  let ry = pad;
  let rw = innerW;
  let rh = innerH;

  function worstRatio(row, sideLen) {
    if (!row.length || sideLen <= 0) return Infinity;
    const sum = row.reduce((s, n) => s + n.area, 0);
    const maxA = Math.max(...row.map((n) => n.area));
    const minA = Math.min(...row.map((n) => n.area));
    const s2 = sum * sum;
    const w2 = sideLen * sideLen;
    return Math.max((w2 * maxA) / s2, s2 / (w2 * minA));
  }

  function layoutRow(row) {
    const sum = row.reduce((s, n) => s + n.area, 0);
    const horiz = rw >= rh;
    if (horiz) {
      const colW = rh > 0 ? sum / rh : 0;
      let curY = ry;
      for (const n of row) {
        const h = colW > 0 ? n.area / colW : 0;
        rects.push({ item: n.item, x: rx, y: curY, w: colW, h });
        curY += h;
      }
      rx += colW;
      rw = Math.max(0, rw - colW);
    } else {
      const rowH = rw > 0 ? sum / rw : 0;
      let curX = rx;
      for (const n of row) {
        const w = rowH > 0 ? n.area / rowH : 0;
        rects.push({ item: n.item, x: curX, y: ry, w, h: rowH });
        curX += w;
      }
      ry += rowH;
      rh = Math.max(0, rh - rowH);
    }
  }

  let row = [];
  for (const n of nodes) {
    const side = Math.min(rw, rh);
    if (row.length === 0) {
      row.push(n);
    } else {
      const curWorst = worstRatio(row, side);
      const nextWorst = worstRatio([...row, n], side);
      if (nextWorst <= curWorst) {
        row.push(n);
      } else {
        layoutRow(row);
        row = [n];
      }
    }
  }
  if (row.length > 0) layoutRow(row);

  return rects;
}

export function renderSpaceLens(svg, items, options) {
  const {
    mode = 'bubble',
    selectedPath = '',
    checkedSet = new Set(),
    onSelect,
    onDrill,
    onHover,
  } = options;

  const box = svg.getBoundingClientRect();
  const width = Math.max(360, Math.floor(box.width || 640));
  const height = Math.max(360, Math.floor(box.height || 420));

  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.innerHTML = '';

  if (!items || items.length === 0) {
    const t = el('text', {
      x: width / 2,
      y: height / 2,
      'text-anchor': 'middle',
      fill: 'var(--bp-muted)',
      'font-size': 14,
    }, '当前筛选条件下没有可展示的项目');
    svg.appendChild(t);
    return;
  }

  const defs = el('defs');
  svg.appendChild(defs);

  if (mode === 'bubble') {
    const circles = packCircles(items, width, height);
    circles.forEach((c, idx) => {
      const pal = paletteFor(c.item);
      const gradId = `sc-grad-${idx}`;
      const grad = el('radialGradient', { id: gradId, cx: '32%', cy: '28%', r: '72%' });
      grad.appendChild(el('stop', { offset: '0%', 'stop-color': pal.fillA }));
      grad.appendChild(el('stop', { offset: '100%', 'stop-color': pal.fillB }));
      defs.appendChild(grad);

      const g = el('g', {
        class: `sc-bubble-g${c.item.path === selectedPath ? ' is-selected' : ''}`,
        'data-path': c.item.path,
      });

      const circle = el('circle', {
        class: 'sc-bubble-shape',
        cx: c.x,
        cy: c.y,
        r: c.r,
        fill: `url(#${gradId})`,
        stroke: checkedSet.has(c.item.path) ? '#ec4899' : pal.stroke,
        'stroke-width': checkedSet.has(c.item.path) ? 3 : 1.7,
        'stroke-dasharray': pal.dash || null,
      });
      g.appendChild(circle);

      // Subtle glossy highlight arc for CleanMyMac depth feel
      if (c.r >= 24) {
        g.appendChild(el('circle', {
          cx: c.x - c.r * 0.22,
          cy: c.y - c.r * 0.24,
          r: c.r * 0.34,
          fill: 'rgba(255,255,255,0.08)',
          'pointer-events': 'none',
        }));
      }

      if (c.r >= 26) {
        const maxChars = Math.max(4, Math.floor((c.r * 1.55) / 8));
        const iconPrefix = c.item.hardLocked ? '🛡 ' : c.item.protection?.locked ? '🔒 ' : c.item.isDir ? '' : '';
        const nameText = truncateLabel(iconPrefix + c.item.name, maxChars);
        g.appendChild(el('text', {
          x: c.x,
          y: c.r >= 38 ? c.y - 4 : c.y + 3,
          'text-anchor': 'middle',
          fill: 'var(--bp-text)',
          'font-size': c.r >= 52 ? 12.5 : 11,
          'font-weight': 600,
          'pointer-events': 'none',
        }, nameText));

        if (c.r >= 34) {
          g.appendChild(el('text', {
            x: c.x,
            y: c.y + 13,
            'text-anchor': 'middle',
            fill: 'var(--bp-text)',
            opacity: '0.82',
            'font-size': 11,
            'pointer-events': 'none',
          }, formatBytes(c.item.size)));
        }
      }

      attachEvents(g, c.item, onSelect, onDrill, onHover);
      svg.appendChild(g);
    });
  } else {
    const rects = computeTreemap(items, width, height);
    rects.forEach((r) => {
      if (r.w < 3 || r.h < 3) return;
      const pal = paletteFor(r.item);
      const inset = 2.5;
      const x = r.x + inset;
      const y = r.y + inset;
      const w = Math.max(2, r.w - inset * 2);
      const h = Math.max(2, r.h - inset * 2);

      const g = el('g', {
        class: `sc-tile-g${r.item.path === selectedPath ? ' is-selected' : ''}`,
        'data-path': r.item.path,
      });

      g.appendChild(el('rect', {
        class: 'sc-tile-rect',
        x,
        y,
        width: w,
        height: h,
        rx: Math.min(8, w / 4, h / 4),
        fill: pal.fillB,
        stroke: checkedSet.has(r.item.path) ? '#ec4899' : pal.stroke,
        'stroke-width': checkedSet.has(r.item.path) ? 2.5 : 1.2,
        'stroke-dasharray': pal.dash || null,
      }));

      // Left accent bar
      if (w >= 26 && h >= 18) {
        g.appendChild(el('rect', {
          x: x + 1,
          y: y + 4,
          width: 3,
          height: Math.max(4, h - 8),
          rx: 2,
          fill: pal.solid,
          'pointer-events': 'none',
        }));
      }

      if (w >= 64 && h >= 32) {
        const maxChars = Math.max(4, Math.floor((w - 18) / 8));
        const prefix = r.item.hardLocked ? '🛡 ' : r.item.protection?.locked ? '🔒 ' : r.item.isDir ? '📁 ' : '';
        g.appendChild(el('text', {
          x: x + 10,
          y: y + 18,
          fill: 'var(--bp-text)',
          'font-size': 11.5,
          'font-weight': 600,
          'pointer-events': 'none',
        }, truncateLabel(prefix + r.item.name, maxChars)));

        if (h >= 46) {
          g.appendChild(el('text', {
            x: x + 10,
            y: y + 34,
            fill: 'var(--bp-text)',
            opacity: '0.78',
            'font-size': 11,
            'pointer-events': 'none',
          }, formatBytes(r.item.size)));
        }
      }

      attachEvents(g, r.item, onSelect, onDrill, onHover);
      svg.appendChild(g);
    });
  }
}

function attachEvents(g, item, onSelect, onDrill, onHover) {
  g.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (onSelect) onSelect(item);
  });
  g.addEventListener('dblclick', (ev) => {
    ev.stopPropagation();
    if (item.isDir && onDrill) onDrill(item);
  });
  g.addEventListener('mouseenter', (ev) => {
    if (onHover) onHover(item, ev);
  });
  g.addEventListener('mousemove', (ev) => {
    if (onHover) onHover(item, ev);
  });
  g.addEventListener('mouseleave', () => {
    if (onHover) onHover(null, null);
  });
}
