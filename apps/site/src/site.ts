/**
 * The site's only script: mobile menu, product tabs, architecture layers, copy button, the hero
 * animation's pause control, pausing that animation while it is off screen, getting the page ready
 * for print, and the hero's dust (drawn once per size; a mouse pointer stirs it). No tracking, no
 * network requests; the one thing it stores is the visitor's pause choice, in their own browser.
 */
const $ = <T extends Element>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const $$ = <T extends Element>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];

// The words this script writes, in the page's language (<html lang>): English, or the Spanish pages at /es/.
const SAY = document.documentElement.lang.startsWith('es')
  ? { openMenu: 'Abrir menú', closeMenu: 'Cerrar menú', copied: 'Copiado', copiedSpoken: 'Solicitud copiada', selected: 'Seleccionado', selectedSpoken: 'Solicitud seleccionada. Presiona Ctrl+C para copiarla.', play: 'Reproducir animación', pause: 'Pausar animación' }
  : { openMenu: 'Open menu', closeMenu: 'Close menu', copied: 'Copied', copiedSpoken: 'Request copied', selected: 'Selected', selectedSpoken: 'Request selected. Press Ctrl+C to copy.', play: 'Play animation', pause: 'Pause animation' };

// Mobile menu ----------------------------------------------------------------------------------
const nav = $<HTMLElement>('#nav');
const toggle = $<HTMLButtonElement>('.nav-toggle');
if (nav && toggle) {
  const set = (open: boolean) => {
    nav.toggleAttribute('data-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? SAY.closeMenu : SAY.openMenu);
  };
  toggle.addEventListener('click', () => set(!nav.hasAttribute('data-open')));
  $$<HTMLAnchorElement>('.nav-links a, .nav-actions a', nav).forEach((a) => a.addEventListener('click', () => set(false)));
  addEventListener('keydown', (e) => e.key === 'Escape' && nav.hasAttribute('data-open') && (set(false), toggle.focus()));
  document.addEventListener('click', (e) => nav.hasAttribute('data-open') && !nav.contains(e.target as Node) && set(false));
  matchMedia('(max-width: 1120px)').addEventListener('change', () => set(false));
}

// Product tabs (WAI-ARIA tabs pattern) ---------------------------------------------------------
const tabs = $$<HTMLButtonElement>('.show-tab');
const select = (tab: HTMLButtonElement, focus = false) => {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    const panel = document.getElementById(t.getAttribute('aria-controls') ?? '');
    if (panel) {
      panel.hidden = !on;
      panel.classList.toggle('active', on);
    }
  }
  if (focus) tab.focus();
};
tabs.forEach((tab, i) => {
  tab.addEventListener('click', () => select(tab));
  tab.addEventListener('keydown', (e) => {
    const k = e.key;
    const next = k === 'ArrowDown' || k === 'ArrowRight' ? i + 1 : k === 'ArrowUp' || k === 'ArrowLeft' ? i - 1 : k === 'Home' ? 0 : k === 'End' ? tabs.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    select(tabs[(next + tabs.length) % tabs.length]!, true);
  });
});

// Architecture layers (vertical tabs: select on click or arrow keys) ---------------------------
const layers = $$<HTMLButtonElement>('.layer');
const panels = $$<HTMLElement>('.arch-panel');
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const show = (layer: HTMLButtonElement, focus = false) => {
  for (const l of layers) {
    const on = l === layer;
    l.setAttribute('aria-selected', String(on));
    l.tabIndex = on ? 0 : -1;
  }
  for (const p of panels) p.hidden = p.dataset.panel !== layer.dataset.layer;
  if (focus) layer.focus();
};
layers.forEach((l, i) => {
  l.addEventListener('click', () => {
    show(l);
    // In one column the description sits below the stack: bring it into view.
    if (matchMedia('(max-width: 960px)').matches) $('.arch-detail')?.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' });
  });
  l.addEventListener('keydown', (e) => {
    const k = e.key;
    const next = k === 'ArrowDown' || k === 'ArrowRight' ? i + 1 : k === 'ArrowUp' || k === 'ArrowLeft' ? i - 1 : k === 'Home' ? 0 : k === 'End' ? layers.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    show(layers[(next + layers.length) % layers.length]!, true);
  });
});

// Copy the code sample -------------------------------------------------------------------------
for (const b of $$<HTMLButtonElement>('[data-copy]')) {
  b.addEventListener('click', async () => {
    const el = document.getElementById(b.dataset.copy!);
    if (!el) return;
    const label = b.textContent;
    const status = $('#copy-status');
    const done = (text: string, spoken: string) => {
      b.textContent = text;
      if (status) status.textContent = spoken;
      setTimeout(() => {
        b.textContent = label;
        if (status) status.textContent = '';
      }, 1600);
    };
    try {
      await navigator.clipboard.writeText(el.innerText);
      done(SAY.copied, SAY.copiedSpoken);
    } catch {
      const r = document.createRange();
      r.selectNodeContents(el);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(r);
      done(SAY.selected, SAY.selectedSpoken);
    }
  });
}

// Pause the hero animation while it is not visible (saves battery; nothing moves off screen) ---
const plane = $<HTMLElement>('.plane');
if (plane && 'IntersectionObserver' in window) {
  new IntersectionObserver(([e]) => plane.classList.toggle('paused', !e!.isIntersecting)).observe(plane);
}

// Print ----------------------------------------------------------------------------------------
// Chrome builds the print preview before lazy images arrive, so every product screen would print
// as an empty frame. Once the page has loaded, fetch them all (a 'beforeprint' handler alone is too
// late). FAQ answers are closed <details>: open them for paper, then put them back.
addEventListener('load', () => $$<HTMLImageElement>('.shot img').forEach((img) => (img.loading = 'eager')));
let printed: HTMLDetailsElement[] = [];
addEventListener('beforeprint', () => {
  printed = $$<HTMLDetailsElement>('.faq-list details').filter((d) => !d.open);
  for (const d of printed) d.open = true;
});
addEventListener('afterprint', () => {
  for (const d of printed) d.open = false;
  printed = [];
});

// Pause control for the hero animation (WCAG 2.2.2). Its own class, .held, so the observer above
// never restarts what the visitor stopped. The label says what a press will do (no aria-pressed:
// a toggle's name must not change). The choice is remembered; storage can be missing or blocked.
const motion = $<HTMLButtonElement>('.motion-toggle');
if (plane && motion) {
  const KEY = 'hero-motion';
  const label = $('span', motion);
  const hold = (held: boolean) => {
    plane.classList.toggle('held', held);
    if (label) label.textContent = held ? SAY.play : SAY.pause;
  };
  try {
    hold(localStorage.getItem(KEY) === 'held');
  } catch {
    /* no storage: start moving, as without the script */
  }
  motion.hidden = false;
  motion.addEventListener('click', () => {
    const held = !plane.classList.contains('held');
    hold(held);
    try {
      if (held) localStorage.setItem(KEY, 'held');
      else localStorage.removeItem(KEY);
    } catch {
      /* the choice holds for this visit only */
    }
  });
}

// Hero dust: a seeded particle sky behind the hero, drawn once per size. Particles gather along two
// broad ribbons that frame the copy and the diagram, with a soft glow in their cores; the dust thins
// out behind the text and the diagram so neither loses contrast. Same seed every time: every visitor
// sees the same sky. Light is added straight into the pixels and shown with one putImageData; the work
// is cut into slices of about 10 ms so the page never stalls, and a resize abandons a sky half drawn.
// A mouse stirs it: the dust beside the pointer gives way and lights up, then drifts back home. Nothing
// stirs on a touch screen, with reduced motion or while the visitor has paused the hero's animation,
// and nothing runs while the pointer rests or is away.
type Pt = [number, number];
/** Ribbons in hero-relative units (0..1 across, 0..1 down): a cubic curve, its width and its share. */
const RIBBONS: { p: [Pt, Pt, Pt, Pt]; width: number; share: number }[] = [
  { p: [[-0.06, 0.62], [0.12, 0.3], [0.3, 0.06], [0.62, -0.02]], width: 0.13, share: 0.5 }, // up from the left, over the top
  { p: [[0.52, -0.04], [0.82, 0.04], [1.0, 0.1], [1.08, 0.58]], width: 0.11, share: 0.36 }, // over the top right, down the right edge
];
const dust = $<HTMLCanvasElement>('canvas.dust');
const hero = dust?.parentElement;
if (dust && hero) {
  /** How much dust shows behind each part of the hero (1 = all of it). */
  const QUIET: [string, number][] = [
    ['.hero h1', 0.3],
    ['.status-chip, .lede, .cta-row, .hero-proof', 0.08],
    ['.plane', 0.2],
  ];
  const STEPS = 1024; // each ribbon is sampled once: point, normal, width and clumpiness
  const CELL = 8; // the quiet zones are worked out once per 8px cell
  const rgb = (v: string) => v.trim().split(/[\s,]+/).map(Number).slice(0, 3);

  // Stirring ----------------------------------------------------------------------------------
  // Every particle keeps its home. The pointer pushes the dust whose home is beside it outwards (a lens:
  // the dust parts around the pointer without crossing over) and drags it a little along its path; a
  // spring brings each particle home again, nearer dust moving more than farther dust. Dust near the
  // pointer also gets brighter (less behind the text). Only the 32px cells where something changed are
  // painted again, from the particles that can reach them. Only a mouse or a pen stirs it: on a touch
  // screen no pointer rests over the hero.
  const fine = matchMedia('(hover: hover) and (pointer: fine)');
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const lively = () => fine.matches && !still.matches;
  const G = 32; // the stirring grid: CSS px per cell
  const REACH = 150; // the pointer pushes the dust within this many CSS px of its path
  const LIGHT = 130; // and lights the dust within this many CSS px of the light
  const DRIFT = 30; // no particle strays further from home (the repaint margin counts on it)
  const PUSH = 0.7; // the outward push on dust whose home is right beside the pointer, CSS px per step, per step
  const DRAG = 0.08; // the share of the pointer's movement passed on to the dust right beside it
  const SPRING = 0.02; // the pull home, per CSS px away
  const DAMP = 0.8; // the speed a particle keeps from one step to the next
  const BRIGHT = 1.5; // dust right beside the light is up to 2.5 times as bright
  /** A finished sky, ready to stir. Places are in CSS px from the hero's top left corner. */
  type Sky = {
    /** Push the dust whose home is beside the pointer's path from (ax, ay) to (bx, by), over dt steps. */
    sweep: (ax: number, ay: number, bx: number, by: number, dt: number) => void;
    /** Move every particle that is away from home on by dt steps; the fastest one's speed. */
    settle: (dt: number) => number;
    /** The light at (x, y) changed: the cells it reaches will be painted again. */
    disc: (x: number, y: number) => void;
    /** Send every particle home at once. */
    rest: () => void;
    /** Paint every cell where something changed, with the light at (lx, ly) and strength la (0..1). */
    paint: (lx: number, ly: number, la: number) => void;
    /** How many particles are away from home. */
    away: () => number;
  };
  type Drawn = {
    w: number;
    h: number;
    W: number;
    H: number;
    k: number;
    n: number;
    X: Float64Array;
    Y: Float64Array;
    A: Float64Array;
    S: Float64Array;
    T: Uint8Array;
    img: ImageData;
    ctx: CanvasRenderingContext2D;
    shine: HTMLCanvasElement;
    tones: number[][];
    calm: (x: number, y: number) => number;
  };
  const alive = ({ w, h, W, H, k, n, X, Y, A, S, T, img, ctx, shine, tones, calm }: Drawn): Sky => {
    const px = img.data;
    const cols = Math.ceil(w / G);
    const rows = Math.ceil(h / G);
    const cells = cols * rows;
    // The particles by home cell, in drawing order (a counting sort).
    const cellOf = (x: number, y: number) => Math.min(rows - 1, (y / G) | 0) * cols + Math.min(cols - 1, (x / G) | 0);
    const first = new Int32Array(cells + 1);
    for (let i = 0; i < n; i++) {
      const c = cellOf(X[i]!, Y[i]!) + 1;
      first[c] = first[c]! + 1;
    }
    for (let c = 0; c < cells; c++) first[c + 1] = first[c + 1]! + first[c]!;
    const items = new Int32Array(n);
    const next = first.slice(0, cells);
    for (let i = 0; i < n; i++) {
      const c = cellOf(X[i]!, Y[i]!);
      items[next[c]!] = i;
      next[c] = next[c]! + 1;
    }
    // The same cells in canvas pixels, and the cell of every pixel column and row (rows times cols).
    const edgeX = new Int32Array(cols + 1);
    const edgeY = new Int32Array(rows + 1);
    for (let g = 0; g < cols; g++) edgeX[g] = Math.min(W, Math.round(g * G * k));
    for (let g = 0; g < rows; g++) edgeY[g] = Math.min(H, Math.round(g * G * k));
    edgeX[cols] = W;
    edgeY[rows] = H;
    const colOf = new Int32Array(W);
    const rowOf = new Int32Array(H);
    for (let g = 0; g < cols; g++) colOf.fill(g, edgeX[g], edgeX[g + 1]);
    for (let g = 0; g < rows; g++) rowOf.fill(g * cols, edgeY[g], edgeY[g + 1]);
    // Depth: nearer dust (up to 1) moves more than farther dust (down to 0.35). Hashed from the
    // particle's number, so the sky's own random sequence, and so the sky, stays the same.
    const Z = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let t = Math.imul(i ^ 0x2545f491, 0x9e3779b1);
      t ^= t >>> 15;
      t = Math.imul(t, 0x85ebca77);
      t ^= t >>> 13;
      Z[i] = 0.35 + 0.65 * ((t >>> 0) / 4294967296);
    }
    const DX = new Float32Array(n); // how far each particle is from home
    const DY = new Float32Array(n);
    const VX = new Float32Array(n); // and how fast it moves, CSS px per step
    const VY = new Float32Array(n);
    const live = new Int32Array(n); // the particles away from home
    const on = new Uint8Array(n);
    let count = 0;
    const dirty = new Uint8Array(cells); // cells to paint again
    const scan = new Uint8Array(cells); // cells holding particles that can reach a dirty cell
    const M = Math.ceil((DRIFT + 2) / G);
    const clampX = (v: number) => (v < 0 ? 0 : v >= W ? W - 1 : v);
    const clampY = (v: number) => (v < 0 ? 0 : v >= H ? H - 1 : v);
    /** A particle at (x, y) paints up to 2x2 canvas pixels: their cells need painting again. */
    const mark = (x: number, y: number) => {
      const cx = Math.floor(x * k - 0.5);
      const cy = Math.floor(y * k - 0.5);
      const c0 = colOf[clampX(cx)]!;
      const c1 = colOf[clampX(cx + 1)]!;
      const r0 = rowOf[clampY(cy)]!;
      const r1 = rowOf[clampY(cy + 1)]!;
      dirty[r0 + c0] = 1;
      dirty[r0 + c1] = 1;
      dirty[r1 + c0] = 1;
      dirty[r1 + c1] = 1;
    };
    const disc = (x: number, y: number) => {
      const r = LIGHT + 2;
      const gy1 = Math.min(rows - 1, Math.floor((y + r) / G));
      const gx1 = Math.min(cols - 1, Math.floor((x + r) / G));
      for (let gy = Math.max(0, Math.floor((y - r) / G)); gy <= gy1; gy++)
        for (let gx = Math.max(0, Math.floor((x - r) / G)); gx <= gx1; gx++) {
          const ex = Math.max(gx * G - x, 0, x - (gx + 1) * G);
          const ey = Math.max(gy * G - y, 0, y - (gy + 1) * G);
          if (ex * ex + ey * ey < r * r) dirty[gy * cols + gx] = 1;
        }
    };
    const sweep = (ax: number, ay: number, bx: number, by: number, dt: number) => {
      const ux = bx - ax;
      const uy = by - ay;
      const len2 = ux * ux + uy * uy;
      // Measured from home, not from where the particle is now: the push then has one balance point
      // per pointer position, so dust swept past the pointer never gets stuck on its far side.
      const gy1 = Math.min(rows - 1, Math.floor((Math.max(ay, by) + REACH) / G));
      const gx1 = Math.min(cols - 1, Math.floor((Math.max(ax, bx) + REACH) / G));
      for (let gy = Math.max(0, Math.floor((Math.min(ay, by) - REACH) / G)); gy <= gy1; gy++)
        for (let gx = Math.max(0, Math.floor((Math.min(ax, bx) - REACH) / G)); gx <= gx1; gx++)
          for (let j = first[gy * cols + gx]!, end = first[gy * cols + gx + 1]!; j < end; j++) {
            const i = items[j]!;
            const x = X[i]!;
            const y = Y[i]!;
            // the nearest point of the path
            const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * ux + (y - ay) * uy) / len2)) : 0;
            const ex = x - ax - ux * t;
            const ey = y - ay - uy * t;
            const d2 = ex * ex + ey * ey;
            if (d2 >= REACH * REACH) continue;
            const d = Math.sqrt(d2);
            let f = 1 - d / REACH;
            f *= f * Z[i]!;
            if (f < 0.002) continue;
            const push = d > 0.01 ? (PUSH * f * dt) / d : 0;
            VX[i] = VX[i]! + ex * push + ux * DRAG * f;
            VY[i] = VY[i]! + ey * push + uy * DRAG * f;
            if (!on[i]) {
              on[i] = 1;
              live[count++] = i;
            }
          }
    };
    const settle = (dt: number) => {
      const damp = DAMP ** dt;
      let fastest = 0;
      for (let j = 0; j < count; ) {
        const i = live[j]!;
        const ox = DX[i]!;
        const oy = DY[i]!;
        let vx = (VX[i]! - SPRING * ox * dt) * damp;
        let vy = (VY[i]! - SPRING * oy * dt) * damp;
        let nx = ox + vx * dt;
        let ny = oy + vy * dt;
        const r2 = nx * nx + ny * ny;
        if (r2 > DRIFT * DRIFT) {
          // the end of its tether: it stops there, keeping only its speed along the edge
          const q = DRIFT / Math.sqrt(r2);
          nx *= q;
          ny *= q;
          const out = (vx * nx + vy * ny) / (DRIFT * DRIFT);
          if (out > 0) {
            vx -= out * nx;
            vy -= out * ny;
          }
        }
        const v2 = vx * vx + vy * vy;
        mark(X[i]! + ox, Y[i]! + oy);
        if (r2 < 0.01 && v2 < 0.0004) {
          // home: it leaves the list, and the last one takes its place
          mark(X[i]!, Y[i]!);
          DX[i] = DY[i] = VX[i] = VY[i] = 0;
          on[i] = 0;
          live[j] = live[--count]!;
          continue;
        }
        mark(X[i]! + nx, Y[i]! + ny);
        DX[i] = nx;
        DY[i] = ny;
        VX[i] = vx;
        VY[i] = vy;
        if (v2 > fastest) fastest = v2;
        j++;
      }
      return Math.sqrt(fastest);
    };
    const rest = () => {
      for (let j = 0; j < count; j++) {
        const i = live[j]!;
        mark(X[i]! + DX[i]!, Y[i]! + DY[i]!);
        mark(X[i]!, Y[i]!);
        DX[i] = DY[i] = VX[i] = VY[i] = 0;
        on[i] = 0;
      }
      count = 0;
    };
    const add = (i: number, c: number[], e: number) => {
      px[i] = px[i]! + c[0]! * e;
      px[i + 1] = px[i + 1]! + c[1]! * e;
      px[i + 2] = px[i + 2]! + c[2]! * e;
    };
    /** The first draw's splat, but only into cells being painted again (the others keep their pixels). */
    const put = (c: number[], a: number, x: number, y: number, size: number) => {
      const s2 = size * size * k * k;
      if (s2 < 1.6) {
        if (x < 0 || y < 0) return;
        const cx = (x * k) | 0;
        const cy = (y * k) | 0;
        if (cx < W && cy < H && dirty[rowOf[cy]! + colOf[cx]!]) add((cy * W + cx) * 4, c, a * s2);
        return;
      }
      const fx = x * k - 0.5;
      const fy = y * k - 0.5;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      if (x0 < 0 || y0 < 0 || x0 + 1 >= W || y0 + 1 >= H) return;
      const dx = fx - x0;
      const dy = fy - y0;
      const e = a * Math.min(4, s2);
      const i = (y0 * W + x0) * 4;
      const r0 = rowOf[y0]!;
      const r1 = rowOf[y0 + 1]!;
      const c0 = colOf[x0]!;
      const c1 = colOf[x0 + 1]!;
      if (dirty[r0 + c0]) add(i, c, e * (1 - dx) * (1 - dy));
      if (dirty[r0 + c1]) add(i + 4, c, e * dx * (1 - dy));
      if (dirty[r1 + c0]) add(i + W * 4, c, e * (1 - dx) * dy);
      if (dirty[r1 + c1]) add(i + W * 4 + 4, c, e * dx * dy);
    };
    const paint = (lx: number, ly: number, la: number) => {
      let any = false;
      scan.fill(0);
      for (let gy = 0; gy < rows; gy++)
        for (let gx = 0; gx < cols; gx++) {
          if (!dirty[gy * cols + gx]) continue;
          any = true;
          for (let sy = Math.max(0, gy - M); sy <= Math.min(rows - 1, gy + M); sy++) scan.fill(1, sy * cols + Math.max(0, gx - M), sy * cols + Math.min(cols - 1, gx + M) + 1);
        }
      if (!any) return;
      // Clear the cells, then add the light of every particle that can reach them, where it is now.
      for (let gy = 0; gy < rows; gy++)
        for (let gx = 0; gx < cols; gx++)
          if (dirty[gy * cols + gx]) for (let y = edgeY[gy]!; y < edgeY[gy + 1]!; y++) px.fill(0, (y * W + edgeX[gx]!) * 4, (y * W + edgeX[gx + 1]!) * 4);
      const glow = la * BRIGHT;
      for (let c = 0; c < cells; c++) {
        if (!scan[c]) continue;
        for (let j = first[c]!, end = first[c + 1]!; j < end; j++) {
          const i = items[j]!;
          const x = X[i]! + DX[i]!;
          const y = Y[i]! + DY[i]!;
          let a = A[i]!;
          if (glow) {
            const ex = x - lx;
            const ey = y - ly;
            const d2 = ex * ex + ey * ey;
            if (d2 < LIGHT * LIGHT) {
              const t = 1 - d2 / (LIGHT * LIGHT);
              const q = calm(X[i]!, Y[i]!);
              a *= 1 + glow * t * t * q * q;
            }
          }
          put(tones[T[i]!]!, a, x, y, S[i]!);
        }
      }
      // Light to opacity, as in the first draw.
      for (let gy = 0; gy < rows; gy++)
        for (let gx = 0; gx < cols; gx++) {
          if (!dirty[gy * cols + gx]) continue;
          for (let y = edgeY[gy]!; y < edgeY[gy + 1]!; y++)
            for (let i = (y * W + edgeX[gx]!) * 4, end = (y * W + edgeX[gx + 1]!) * 4; i < end; i += 4) {
              const m = Math.max(px[i]!, px[i + 1]!, px[i + 2]!);
              if (!m) continue;
              px[i] = (px[i]! * 255) / m;
              px[i + 1] = (px[i + 1]! * 255) / m;
              px[i + 2] = (px[i + 2]! * 255) / m;
              px[i + 3] = m;
            }
        }
      // Show them a run of cells at a time, with the haze and the sparkles added over them again.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'lighter';
      for (let gy = 0; gy < rows; gy++)
        for (let gx = 0; gx < cols; ) {
          if (!dirty[gy * cols + gx]) {
            gx++;
            continue;
          }
          let end = gx;
          while (end < cols && dirty[gy * cols + end]) dirty[gy * cols + end++] = 0;
          const x0 = edgeX[gx]!;
          const y0 = edgeY[gy]!;
          const rw = edgeX[end]! - x0;
          const rh = edgeY[gy + 1]! - y0;
          if (rw > 0 && rh > 0) {
            ctx.putImageData(img, 0, 0, x0, y0, rw, rh);
            ctx.drawImage(shine, x0, y0, rw, rh, x0, y0, rw, rh);
          }
          gx = end;
        }
    };
    return { sweep, settle, disc, rest, paint, away: () => count };
  };

  let sky: Sky | null = null; // the last finished sky, while a mouse may stir it
  let run = 0; // the latest draw; an older one stops at its next slice
  const draw = async () => {
    const me = ++run;
    sky = null; // nothing stirs a sky being drawn
    const box = hero.getBoundingClientRect();
    const w = Math.round(box.width);
    const h = Math.round(box.height);
    const ctx = dust.getContext('2d');
    if (!w || !h || !ctx) return;
    // One canvas pixel per CSS pixel on wide screens (dust needs no more); up to 1.5 on phones.
    const k = w >= 900 ? 1 : Math.min(window.devicePixelRatio || 1, 1.5);
    const W = Math.round(w * k);
    const H = Math.round(h * k);
    let slice = performance.now() + 10;
    const onward = async () => {
      if (performance.now() < slice) return me === run;
      await new Promise((resolve) => setTimeout(resolve, 0));
      slice = performance.now() + 10;
      return me === run;
    };
    const zones = QUIET.flatMap(([sel, keep]) =>
      $$<HTMLElement>(sel, hero).map((el) => {
        const r = el.getBoundingClientRect();
        return { x0: r.left - box.left, y0: r.top - box.top, x1: r.right - box.left, y1: r.bottom - box.top, keep };
      }),
    );
    const GW = Math.ceil(w / CELL);
    const GH = Math.ceil(h / CELL);
    const calmGrid = new Float32Array(GW * GH);
    for (let gy = 0; gy < GH; gy++)
      for (let gx = 0; gx < GW; gx++) {
        const x = (gx + 0.5) * CELL;
        const y = (gy + 0.5) * CELL;
        let q = 1;
        for (const z of zones) {
          const dx = Math.max(z.x0 - x, 0, x - z.x1);
          const dy = Math.max(z.y0 - y, 0, y - z.y1);
          q = Math.min(q, z.keep + (1 - z.keep) * Math.min(1, Math.sqrt(dx * dx + dy * dy) / 70));
        }
        calmGrid[gy * GW + gx] = q;
      }
    const calm = (x: number, y: number) => calmGrid[((y / CELL) | 0) * GW + ((x / CELL) | 0)] ?? 1;
    const style = getComputedStyle(dust);
    const tones = ['--dust-1', '--dust-2', '--dust-3'].map((v) => rgb(style.getPropertyValue(v)));
    // mulberry32: small, fast, seeded
    let seed = 0x5eed1e;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    // close enough to a normal spread for dust (mean 0, sd 1), and far cheaper than Box-Muller
    const gauss = () => (rand() + rand() + rand() + rand() - 2) * 1.732;
    // Light accumulates in the RGB channels (a clamped array: past 255 it saturates, like light).
    const img = new ImageData(W, H);
    const px = img.data;
    const lit = new Uint8Array(W * H); // pixels that got light, so the last pass visits only those
    const touched: number[] = [];
    const add = (i: number, c: number[], e: number) => {
      px[i] = px[i]! + c[0]! * e;
      px[i + 1] = px[i + 1]! + c[1]! * e;
      px[i + 2] = px[i + 2]! + c[2]! * e;
      if (!lit[i >> 2]) {
        lit[i >> 2] = 1;
        touched.push(i);
      }
    };
    /** A particle of `size` CSS pixels and opacity `a`: one pixel when it is smaller than one, else
     * spread over its four nearest pixels. */
    const splat = (c: number[], a: number, x: number, y: number, size: number) => {
      const s2 = size * size * k * k;
      if (s2 < 1.6) {
        add((((y * k) | 0) * W + ((x * k) | 0)) * 4, c, a * s2);
        return;
      }
      const fx = x * k - 0.5;
      const fy = y * k - 0.5;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      if (x0 < 0 || y0 < 0 || x0 + 1 >= W || y0 + 1 >= H) return;
      const dx = fx - x0;
      const dy = fy - y0;
      const e = a * Math.min(4, s2);
      const i = (y0 * W + x0) * 4;
      add(i, c, e * (1 - dx) * (1 - dy));
      add(i + 4, c, e * dx * (1 - dy));
      add(i + W * 4, c, e * (1 - dx) * dy);
      add(i + W * 4 + 4, c, e * dx * dy);
    };
    const sparkles: number[] = []; // x, y, size, alpha
    const haze: number[] = []; // x, y, radius, alpha
    const unit = Math.min(w, h * 1.5);
    const total = Math.round(Math.min(110000, Math.max(24000, (w * h) / 13)));
    // Every particle is kept (home, opacity, size, tone) so a mouse can move it later; the ribbons
    // make at most 86% of the total and the even dusting 10%.
    const X = new Float64Array(total);
    const Y = new Float64Array(total);
    const A = new Float64Array(total);
    const S = new Float64Array(total);
    const T = new Uint8Array(total);
    let n = 0;
    const keep = (tone: number, a: number, x: number, y: number, size: number) => {
      X[n] = x;
      Y[n] = y;
      A[n] = a;
      S[n] = size;
      T[n++] = tone;
    };
    for (const r of RIBBONS) {
      const [ax, ay, bx, by, cx, cy, dx, dy] = r.p.flatMap(([u, v]) => [u * w, v * h]) as [number, number, number, number, number, number, number, number];
      const curve = new Float32Array((STEPS + 1) * 6);
      for (let j = 0; j <= STEPS; j++) {
        const t = j / STEPS;
        const m = 1 - t;
        const x = m * m * m * ax + 3 * m * m * t * bx + 3 * m * t * t * cx + t * t * t * dx;
        const y = m * m * m * ay + 3 * m * m * t * by + 3 * m * t * t * cy + t * t * t * dy;
        const tx = 3 * m * m * (bx - ax) + 6 * m * t * (cx - bx) + 3 * t * t * (dx - cx);
        const ty = 3 * m * m * (by - ay) + 6 * m * t * (cy - by) + 3 * t * t * (dy - cy);
        const len = Math.sqrt(tx * tx + ty * ty) || 1;
        curve.set([x, y, -ty / len, tx / len, r.width * unit * (0.6 + 0.6 * Math.sin(t * Math.PI)), 0.72 + 0.28 * Math.sin(t * 17 + Math.sin(t * 6) * 2.4) ** 2], j * 6);
      }
      // streaks: lanes inside the ribbon, each a little denser than the space between them
      const lanes = Array.from({ length: 9 }, () => ({ off: gauss() * 0.42, weight: 0.4 + rand() }));
      const lanesTotal = lanes.reduce((sum, l) => sum + l.weight, 0);
      const lane = () => {
        let pick = rand() * lanesTotal;
        for (const l of lanes) if ((pick -= l.weight) <= 0) return l.off;
        return 0;
      };
      const count = Math.round(total * r.share);
      for (let i = 0; i < count; i++) {
        if (!(i & 2047) && !(await onward())) return;
        const j = ((rand() * (STEPS + 1)) | 0) * 6;
        if (rand() > curve[j + 5]!) continue; // clumps along the ribbon
        const width = curve[j + 4]!;
        const loose = rand() < 0.25; // a quarter of the dust drifts out of the streaks
        const off = (loose ? gauss() * 0.75 : lane() + gauss() * 0.11) * width;
        const x = curve[j]! + curve[j + 2]! * off + gauss() * 2;
        const y = curve[j + 1]! + curve[j + 3]! * off + gauss() * 2;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const q = off / width;
        const core = Math.exp(-2.2 * q * q);
        const quiet = calm(x, y);
        const alpha = (0.22 + 0.78 * core) * (0.35 + 0.65 * rand()) * quiet;
        const pick = rand();
        if (rand() < 0.004 * core) sparkles.push(x, y, 1.6 + rand() * 1.2, Math.min(1, alpha * 1.8));
        else keep(pick > 0.94 ? 2 : pick > 0.68 ? 1 : 0, alpha, x, y, 0.7 + rand() ** 4 * 1.1);
        // haze: soft glows along the core make the ribbon shine
        if (i % 160 === 0 && core > 0.4) haze.push(x, y, 50 + rand() * 90, 0.05 * quiet);
      }
    }
    // a thin, even dusting over the whole hero so the ribbons never end on black
    for (let i = 0, count = Math.round(total * 0.1); i < count; i++) {
      if (!(i & 2047) && !(await onward())) return;
      const x = rand() * w;
      const y = rand() * h;
      keep(rand() > 0.85 ? 2 : 0, (0.1 + rand() * 0.35) * calm(x, y), x, y, 0.6 + rand() ** 4);
    }
    // the light of every particle, in the order they were made
    for (let i = 0; i < n; i++) {
      if (!(i & 4095) && !(await onward())) return;
      splat(tones[T[i]!]!, A[i]!, X[i]!, Y[i]!, S[i]!);
    }
    // Opacity from the light: a pixel is as opaque as its brightest channel, so over the dark ground
    // it shows exactly the light it gathered, and empty sky stays transparent.
    for (let t = 0; t < touched.length; t++) {
      if (!(t & 16383) && !(await onward())) return;
      const i = touched[t]!;
      const m = Math.max(px[i]!, px[i + 1]!, px[i + 2]!);
      if (!m) continue;
      px[i] = (px[i]! * 255) / m;
      px[i + 1] = (px[i + 1]! * 255) / m;
      px[i + 2] = (px[i + 2]! * 255) / m;
      px[i + 3] = m;
    }
    if (!(await onward())) return;
    // Only now touch the canvas (resizing it clears it), so a redraw never shows an empty sky.
    dust.width = W;
    dust.height = H;
    ctx.putImageData(img, 0, 0);
    // The haze and the sparkles' glows, added on top as light. The haze is drawn at an eighth of the
    // size and scaled up: it is all soft edges, and that is 64 times fewer pixels to blend.
    const glow = (g2: CanvasRenderingContext2D, x: number, y: number, radius: number, c: number[], a: number) => {
      const g = g2.createRadialGradient(x, y, 0, x, y, radius);
      g.addColorStop(0, `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`);
      g.addColorStop(1, `rgba(${c[0]},${c[1]},${c[2]},0)`);
      g2.fillStyle = g;
      g2.fillRect(x - radius, y - radius, 2 * radius, 2 * radius);
    };
    const small = document.createElement('canvas');
    small.width = Math.ceil(w / 8);
    small.height = Math.ceil(h / 8);
    const sctx = small.getContext('2d');
    if (sctx) {
      sctx.globalCompositeOperation = 'lighter';
      sctx.scale(1 / 8, 1 / 8);
      for (let i = 0; i < haze.length; i += 4) glow(sctx, haze[i]!, haze[i + 1]!, haze[i + 2]!, tones[1]!, haze[i + 3]!);
    }
    const lightUp = (g2: CanvasRenderingContext2D) => {
      g2.globalCompositeOperation = 'lighter';
      g2.imageSmoothingQuality = 'high';
      g2.drawImage(small, 0, 0, W, H);
      g2.setTransform(k, 0, 0, k, 0, 0);
      for (let i = 0; i < sparkles.length; i += 4) {
        const [x, y, size, a] = [sparkles[i]!, sparkles[i + 1]!, sparkles[i + 2]!, sparkles[i + 3]!];
        glow(g2, x, y, size * 3.2, tones[0]!, a * 0.16);
        glow(g2, x, y, size * 0.7, tones[2]!, a);
      }
    };
    lightUp(ctx);
    dust.classList.add('drawn');
    // To stir it, keep the pixels and the haze and sparkles on a canvas of their own (painting a cell
    // again puts its pixels back, then adds that light over them).
    if (!lively()) return;
    const shine = document.createElement('canvas');
    shine.width = W;
    shine.height = H;
    const g2 = shine.getContext('2d');
    if (!g2) return;
    lightUp(g2);
    sky = alive({ w, h, W, H, k, n, X, Y, A, S, T, img, ctx, shine, tones, calm });
    shown = { a: 0, x: 0, y: 0 }; // a new sky has no light on it yet: if the pointer is over it, light it
    prev = null;
    wake();
  };
  // Draw once the fonts are in (the headline's size decides the quiet zones), then again only when
  // the hero changes size; the sky is the same for the same size.
  let size = '';
  let queued = 0;
  let ready = false;
  const redraw = () => {
    const r = hero.getBoundingClientRect();
    const next = `${Math.round(r.width)}x${Math.round(r.height)}`;
    if (!ready || next === size) return;
    size = next;
    void draw();
  };
  new ResizeObserver(() => {
    cancelAnimationFrame(queued);
    queued = requestAnimationFrame(redraw);
  }).observe(hero);
  const start = () => {
    ready = true;
    redraw();
  };
  if (document.fonts) void document.fonts.ready.then(start, start);
  else start();

  // The pointer: a frame is drawn only while something moves ----------------------------------
  const STEP = 1000 / 60; // one step of the motion, in ms: the same speed at any refresh rate
  type Spot = { x: number; y: number };
  let seen: Spot | null = null; // the pointer in the viewport, while it is over the hero
  let ptr: Spot | null = null; // the same from the hero's top left corner
  let prev: Spot | null = null; // the pointer at the last step
  let light = { a: 0, x: 0, y: 0 }; // the light: strength (0..1) and place; it trails the pointer
  let shown = { a: 0, x: 0, y: 0 }; // the light as last painted
  let stirred = false; // the pointer moved since the last frame
  let frame = 0;
  let clock = 0;
  let slow = 0; // frames in a row that took too long
  let skip = 0; // frames to leave out: a slow computer moves the dust every other frame
  const paused = () => !lively() || !!plane?.classList.contains('held');
  /** Send the dust home and put the light out, at once. */
  const calmDown = () => {
    const s = sky;
    if (!s) return;
    s.rest();
    if (shown.a) s.disc(shown.x, shown.y);
    light = { a: 0, x: 0, y: 0 };
    shown = { a: 0, x: 0, y: 0 };
    prev = null;
    s.paint(0, 0, 0);
  };
  const tick = (now: number) => {
    frame = 0;
    const s = sky;
    if (!s) return;
    if (paused()) return calmDown();
    if (skip) {
      skip--;
      frame = requestAnimationFrame(tick);
      return;
    }
    const began = performance.now();
    const dt = clock ? Math.min(3, Math.max(0.25, (now - clock) / STEP)) : 1;
    clock = now;
    // The light fades in where the pointer is, trails it, and fades out where the pointer left.
    const goal = ptr ? 1 : 0;
    if (ptr) {
      if (!light.a) light = { a: 0, x: ptr.x, y: ptr.y };
      const ease = Math.min(1, 0.3 * dt);
      light.x += (ptr.x - light.x) * ease;
      light.y += (ptr.y - light.y) * ease;
      if (Math.abs(ptr.x - light.x) < 0.3 && Math.abs(ptr.y - light.y) < 0.3) light = { a: light.a, x: ptr.x, y: ptr.y };
    }
    light.a += (goal - light.a) * Math.min(1, 0.12 * dt);
    if (Math.abs(goal - light.a) < 0.01) light.a = goal;
    if (ptr) s.sweep((prev ?? ptr).x, (prev ?? ptr).y, ptr.x, ptr.y, dt);
    prev = ptr;
    const fastest = s.settle(dt);
    if (light.a !== shown.a || light.x !== shown.x || light.y !== shown.y) {
      if (shown.a) s.disc(shown.x, shown.y);
      if (light.a) s.disc(light.x, light.y);
      shown = { ...light };
    }
    s.paint(light.x, light.y, light.a);
    const moving = stirred || fastest > 0.02 || light.a !== goal || (ptr ? light.x !== ptr.x || light.y !== ptr.y : s.away() > 0);
    stirred = false;
    // A slow computer moves the dust every other frame; one too slow for that keeps the still sky.
    const spent = performance.now() - began;
    skip = spent > 12 ? 1 : 0;
    slow = spent > 40 ? slow + 1 : 0;
    if (slow >= 3) {
      calmDown();
      sky = null;
      return;
    }
    if (moving) frame = requestAnimationFrame(tick);
    else clock = 0;
  };
  const wake = () => {
    if (!frame && sky && !paused()) frame = requestAnimationFrame(tick);
  };
  const locate = () => {
    if (!seen) return;
    const r = hero.getBoundingClientRect();
    const x = seen.x - r.left;
    const y = seen.y - r.top;
    ptr = x >= 0 && y >= 0 && x < r.width && y < r.height ? { x, y } : null;
    if (!ptr) seen = prev = null;
    stirred = true;
    wake();
  };
  const leave = () => {
    seen = ptr = prev = null;
    stirred = true;
    wake();
  };
  hero.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerType === 'touch') return;
      seen = { x: e.clientX, y: e.clientY };
      locate();
    },
    { passive: true },
  );
  hero.addEventListener('pointerleave', leave);
  addEventListener('blur', leave);
  addEventListener('scroll', locate, { passive: true });
  // The visitor's pause (the button above) and a change of settings stop it at once.
  motion?.addEventListener('click', () => paused() && calmDown());
  const recheck = () => {
    if (!lively()) {
      calmDown();
      sky = null;
    } else if (!sky) {
      size = '';
      redraw();
    }
  };
  fine.addEventListener('change', recheck);
  still.addEventListener('change', recheck);
}

// Scroll sky: the hero's starlight carried down the page. A seeded field of faint dust on a fixed
// canvas behind the sections, moving at a third of the page's speed, densest around Architecture.
// With reduced motion or while the hero's animation is paused, it holds still.
{
  const heroDust = $<HTMLCanvasElement>('canvas.dust');
  const sky = document.createElement('canvas');
  sky.className = 'sky';
  sky.setAttribute('aria-hidden', 'true');
  document.body.prepend(sky);
  const ctx = sky.getContext('2d');
  const tones = heroDust
    ? ['--dust-1', '--dust-2', '--dust-3'].map((v) => getComputedStyle(heroDust).getPropertyValue(v).trim().split(/\s+/).join(','))
    : ['100,191,255', '47,155,240', '226,220,255'];
  const RATE = 0.33; // the sky moves at this share of the page's speed
  type Star = { x: number; y: number; r: number; a: number; t: number };
  let stars: Star[] = [];
  let span = 0; // the sky's height in CSS px
  let frame = 0;
  const still = () => reduced() || !!plane?.classList.contains('held');
  const layout = () => {
    const doc = document.documentElement.scrollHeight;
    span = innerHeight + (doc - innerHeight) * RATE;
    const arch = $<HTMLElement>('#architecture');
    const archMid = arch ? (arch.offsetTop + arch.offsetHeight / 2) * RATE : span / 2;
    let seed = 0x5eed;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const count = Math.round((innerWidth * span) / 2600);
    stars = [];
    for (let i = 0; i < count; i++) {
      const y = rand() * span;
      // Densest around Architecture: keep each star with a chance that grows near it.
      const near = Math.exp(-(((y - archMid) / (innerHeight * 0.9)) ** 2));
      if (rand() > 0.35 + 0.65 * near) continue;
      stars.push({ x: rand() * innerWidth, y, r: rand() < 0.08 ? 1.4 : 0.7 + rand() * 0.5, a: 0.16 + rand() * 0.5 * (0.5 + near), t: Math.floor(rand() * 3) });
    }
    const ratio = Math.min(devicePixelRatio || 1, 2);
    sky.width = Math.round(innerWidth * ratio);
    sky.height = Math.round(innerHeight * ratio);
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
    draw();
    sky.classList.add('drawn');
  };
  const draw = () => {
    frame = 0;
    if (!ctx) return;
    const off = still() ? 0 : scrollY * RATE;
    // Fade in below the hero so its own dust stays the star there.
    const heroEnd = (hero?.offsetHeight ?? innerHeight) - scrollY;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    for (const s of stars) {
      const y = s.y - off;
      if (y < -2 || y > innerHeight + 2) continue;
      const fade = Math.min(1, Math.max(0, (y - heroEnd) / 240));
      if (!fade) continue;
      ctx.fillStyle = `rgba(${tones[s.t]},${(s.a * fade).toFixed(3)})`;
      ctx.fillRect(s.x, y, s.r, s.r);
    }
  };
  const later = () => { if (!frame) frame = requestAnimationFrame(draw); };
  addEventListener('scroll', later, { passive: true });
  let resize = 0;
  addEventListener('resize', () => { clearTimeout(resize); resize = window.setTimeout(layout, 150); });
  motion?.addEventListener('click', later);
  addEventListener('load', layout);
  layout();
}

// Hero flow: a few hundred bright motes stream along the starlight ribbons, each in its own lane and
// at its own speed, with a short trail. They bend around the pointer and brighten near it; on a touch
// screen they flow on their own. Nothing runs with reduced motion, while the hero's animation is
// paused, while the hero is off screen or while the tab is hidden.
if (dust && hero) {
  const flow = document.createElement('canvas');
  flow.className = 'flow';
  flow.setAttribute('aria-hidden', 'true');
  dust.after(flow);
  const ctx = flow.getContext('2d');
  const tones = ['100,191,255', '47,155,240', '226,220,255'];
  type Mote = { r: number; t: number; lane: number; speed: number; size: number; tone: number; a: number; bx: number; by: number; px: number; py: number };
  let motes: Mote[] = [];
  let w = 0;
  let h = 0;
  let visible = true;
  let frame = 0;
  let last = 0;
  let pointer: { x: number; y: number } | null = null;
  let seed = 0xf10a;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const off = () => reduced() || !!plane?.classList.contains('held') || !visible || document.hidden;
  /** Point and unit normal on ribbon r at t (0..1), in CSS px. */
  const at = (r: number, t: number) => {
    const [[ax, ay], [bx, by], [cx, cy], [dx, dy]] = RIBBONS[r]!.p;
    const m = 1 - t;
    const x = (m * m * m * ax + 3 * m * m * t * bx + 3 * m * t * t * cx + t * t * t * dx) * w;
    const y = (m * m * m * ay + 3 * m * m * t * by + 3 * m * t * t * cy + t * t * t * dy) * h;
    const tx = (3 * m * m * (bx - ax) + 6 * m * t * (cx - bx) + 3 * t * t * (dx - cx)) * w;
    const ty = (3 * m * m * (by - ay) + 6 * m * t * (cy - by) + 3 * t * t * (dy - cy)) * h;
    const len = Math.hypot(tx, ty) || 1;
    return { x, y, nx: -ty / len, ny: tx / len, len };
  };
  const layout = () => {
    w = hero.clientWidth;
    h = hero.clientHeight;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    flow.width = Math.round(w * ratio);
    flow.height = Math.round(h * ratio);
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
    const unit = Math.min(w, h * 1.5);
    const count = Math.round(Math.min(420, Math.max(120, (w * h) / 3200)));
    seed = 0xf10a;
    motes = Array.from({ length: count }, () => {
      const r = rand() < 0.55 ? 0 : 1;
      const lane = (rand() + rand() + rand() - 1.5) * RIBBONS[r]!.width * unit * 0.9;
      const p = at(r, rand());
      return { r, t: rand(), lane, speed: 22 + rand() * 46, size: rand() < 0.12 ? 1.8 : 0.9 + rand() * 0.6, tone: rand() < 0.1 ? 2 : rand() < 0.5 ? 1 : 0, a: 0.35 + rand() * 0.5, bx: 0, by: 0, px: p.x, py: p.y };
    });
  };
  const step = (now: number) => {
    frame = 0;
    if (!ctx) return;
    if (off()) {
      ctx.clearRect(0, 0, w, h);
      last = 0;
      return;
    }
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
    last = now;
    // Trails: fade what was drawn instead of clearing it.
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'lighter';
    for (const m of motes) {
      const p0 = at(m.r, m.t);
      m.t += (m.speed * dt) / p0.len;
      if (m.t > 1) {
        m.t -= 1;
        const s = at(m.r, m.t);
        m.px = s.x + s.nx * m.lane;
        m.py = s.y + s.ny * m.lane;
      }
      const p = at(m.r, m.t);
      let x = p.x + p.nx * m.lane;
      let y = p.y + p.ny * m.lane;
      let glow = 1;
      if (pointer) {
        // Part around the pointer (a lens) and light up beside it.
        const dx = x - pointer.x;
        const dy = y - pointer.y;
        const d = Math.hypot(dx, dy) || 1;
        if (d < 170) {
          const k = (1 - d / 170) ** 2;
          m.bx += ((dx / d) * 60 * k - m.bx) * 0.12;
          m.by += ((dy / d) * 60 * k - m.by) * 0.12;
          glow = 1 + 2.2 * k;
        } else {
          m.bx *= 0.94;
          m.by *= 0.94;
        }
      } else {
        m.bx *= 0.94;
        m.by *= 0.94;
      }
      x += m.bx;
      y += m.by;
      // Brightest mid-ribbon, fading at both ends so motes never pop in or out.
      const edge = Math.min(1, m.t * 6, (1 - m.t) * 6);
      const a = Math.min(1, m.a * glow * edge);
      ctx.strokeStyle = `rgba(${tones[m.tone]},${a.toFixed(3)})`;
      ctx.lineWidth = m.size;
      ctx.beginPath();
      ctx.moveTo(m.px, m.py);
      ctx.lineTo(x, y);
      ctx.stroke();
      m.px = x;
      m.py = y;
    }
    frame = requestAnimationFrame(step);
  };
  const start = () => { if (!frame && !off()) frame = requestAnimationFrame(step); };
  new IntersectionObserver(([e]) => { visible = !!e?.isIntersecting; start(); }).observe(hero);
  document.addEventListener('visibilitychange', start);
  motion?.addEventListener('click', () => requestAnimationFrame(() => (off() ? ctx?.clearRect(0, 0, w, h) : start())));
  hero.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    const b = hero.getBoundingClientRect();
    pointer = { x: e.clientX - b.left, y: e.clientY - b.top };
  });
  hero.addEventListener('pointerleave', () => { pointer = null; });
  let resize = 0;
  addEventListener('resize', () => { clearTimeout(resize); resize = window.setTimeout(layout, 150); });
  layout();
  start();
}
