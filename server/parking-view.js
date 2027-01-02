// A small grid of cell averages from the RGB picture already fed to YOLO.
// Store only the grid for each parked box, never a copy of the whole frame.
const COLS = 12;
const ROWS = 8;
const CELLS = COLS * ROWS;

export function parkingView(rgb, stride, scale, bbox) {
  const [x, y, width, height] = bbox.map(n => n / scale);
  if (width < COLS || height < ROWS || x < 0 || y < 0 ||
      x + width > stride || y + height > rgb.length / (3 * stride)) return null;
  const grid = Buffer.alloc(3 * CELLS);
  let i = 0;
  for (let row = 0; row < ROWS; row++) {
    const top = Math.floor(y + height * row / ROWS);
    const bottom = Math.floor(y + height * (row + 1) / ROWS);
    for (let col = 0; col < COLS; col++) {
      const left = Math.floor(x + width * col / COLS);
      const right = Math.floor(x + width * (col + 1) / COLS);
      let r = 0, g = 0, b = 0;
      for (let v = top; v < bottom; v++) {
        for (let u = left; u < right; u++) {
          const j = 3 * (v * stride + u);
          r += rgb[j]; g += rgb[j + 1]; b += rgb[j + 2];
        }
      }
      const count = (bottom - top) * (right - left);
      grid[i++] = r / count;
      grid[i++] = g / count;
      grid[i++] = b / count;
    }
  }
  return describeView(grid);
}

export function describeView(grid) {
  if (!grid || grid.length !== 3 * CELLS) return null;
  const light = [];
  const colour = [];
  let vivid = 0;
  for (let i = 0; i < grid.length; i += 3) {
    const r = grid[i], g = grid[i + 1], b = grid[i + 2];
    light.push((r + g + b) / 3);
    colour.push(r - g, g - b, b - r);
    if (Math.max(r, g, b) - Math.min(r, g, b) > 55) vivid++;
  }
  const mean = light.reduce((a, b) => a + b) / CELLS;
  const contrast = light.map(v => v - mean);
  const clear = mean > 25 && mean < 230 && Math.hypot(...contrast) > 6 * Math.sqrt(CELLS);
  return { grid, clear, contrast, colour: vivid >= CELLS / 3 ? colour : null };
}

function correlation(a, b) {
  return a.reduce((sum, v, i) => sum + v * b[i], 0) / (Math.hypot(...a) * Math.hypot(...b) || 1);
}

// Use the distribution of distinctive paint and the window/body pattern
// together. White, grey and night-vision images must not get this shortcut.
export function matchingPaint(a, b) {
  return a?.clear && b?.clear && a.colour && b.colour &&
    correlation(a.colour, b.colour) >= 0.9 && correlation(a.contrast, b.contrast) >= 0.4;
}

// Compare the centre of the doors, away from lights, wheels and the road.
// Only veto a strong disagreement across most of the patch. A dark or
// washed-out view does not tell us what colour the vehicle is.
function bodyPaint(view) {
  if (!view?.clear) return null;
  let pale = 0;
  const vivid = [0, 0, 0];
  for (let y = 3; y <= 5; y++) {
    for (let x = 3; x <= 8; x++) {
      const i = (y * COLS + x) * 3;
      const rgb = view.grid.subarray(i, i + 3);
      const max = Math.max(...rgb);
      const min = Math.min(...rgb);
      if (min >= 100 && max < 250 && max - min < 65) pale++;
      if (max - min >= 85) vivid[rgb.indexOf(max)]++;
    }
  }
  if (pale >= 12) return 'pale';
  const channel = vivid.findIndex(n => n >= 12);
  return channel < 0 ? null : channel;
}

export function conflictingPaint(a, b) {
  const first = bodyPaint(a);
  if (first === null) return false;
  const second = bodyPaint(b);
  return second !== null && first !== second;
}

// A detector miss alone tells us nothing. Require a visibly different scene
// that stays steady in the same patch across several unobstructed frames.
export function vacancyEvidence(occupied, current, previous, now, maxGap) {
  if (!occupied?.clear || !current?.clear ||
      Math.abs(correlation(occupied.contrast, current.contrast)) > 0.25 ||
      (occupied.colour && current.colour && correlation(occupied.colour, current.colour) > 0.65)) return null;
  if (!previous || now - previous.last > maxGap ||
      correlation(previous.view.contrast, current.contrast) < 0.75) {
    return { view: current, first: now, last: now, count: 1 };
  }
  if (now > previous.last) { previous.last = now; previous.count++; }
  return previous;
}
