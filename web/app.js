// Okemo 3D map, v1 (MapLibre GL JS). Data comes from prep/prep_data.py.
import * as maplibregl from 'https://unpkg.com/maplibre-gl@6.21.0/dist/maplibre-gl.mjs';

const $ = (id) => document.getElementById(id);
const status = (msg) => { $('status').textContent = msg || ''; };

const meta = await fetch('data/meta.json').then((r) => r.json());
// Absolute URL for the tile template (new URL() would escape the {z}/{x}/{y} braces).
const tilesUrl = location.href.replace(/[^/]*([?#].*)?$/, '') + meta.terrain.tiles;

const DIFF_COLOR = ['match', ['get', 'difficulty'],
  'green', '#2e9b3e',
  'blue', '#1f5fd6',
  'black', '#111111',
  'double_black', '#111111',
  /* unknown */ '#7a7a7a'];

const demSource = () => ({
  type: 'raster-dem', tiles: [tilesUrl], encoding: 'mapbox', tileSize: meta.terrain.tileSize,
  minzoom: meta.terrain.minzoom, maxzoom: meta.terrain.maxzoom,
  attribution: 'Elevation: USGS 3DEP lidar',
});

const style = {
  version: 8,
  // GUESS: public MapLibre demo font server, only used for run and lift labels.
  glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
  sources: {
    terrain: demSource(),
    hillshade: demSource(), // separate source for hillshade, as MapLibre recommends
    // GUESS: Esri World Imagery for the optional satellite layer (fine for a personal prototype;
    // swap for NAIP tiles we make ourselves before publishing anything).
    satellite: {
      type: 'raster', tileSize: 256, maxzoom: 19,
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
      attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    },
    trails: { type: 'geojson', data: { type: 'FeatureCollection', features: [] },
      attribution: '© OpenStreetMap contributors' },
    lifts: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
  },
  layers: [
    { id: 'bg', type: 'background', paint: { 'background-color': '#eef2f5' } },
    // Snow-ish tint by elevation: valley greens/grays to white summit.
    { id: 'relief', type: 'color-relief', source: 'hillshade',
      paint: { 'color-relief-color': ['interpolate', ['linear'], ['elevation'],
        250, '#c9d3c4', 450, '#dfe5dc', 700, '#eef2f2', 1000, '#ffffff'] } },
    { id: 'satellite', type: 'raster', source: 'satellite', layout: { visibility: 'none' } },
    { id: 'hillshade', type: 'hillshade', source: 'hillshade',
      paint: { 'hillshade-method': 'multidirectional', 'hillshade-exaggeration': 0.6,
        'hillshade-shadow-color': '#5b6878', 'hillshade-highlight-color': '#ffffff' } },

    // Run areas (glades, wide open slopes mapped as polygons)
    { id: 'trail-areas', type: 'fill', source: 'trails', filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'fill-color': DIFF_COLOR, 'fill-opacity': 0.18 } },
    { id: 'trail-area-edges', type: 'line', source: 'trails', filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'line-color': DIFF_COLOR, 'line-width': 1, 'line-opacity': 0.6 } },

    // Run lines: white casing, expert gets a yellow casing so it stands apart from single black.
    { id: 'trail-casing', type: 'line', source: 'trails', filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['case', ['==', ['get', 'difficulty'], 'double_black'], '#f2c200', '#ffffff'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 12, 2.5, 16, 7] } },
    { id: 'trail-line', type: 'line', source: 'trails',
      filter: ['all', ['==', ['geometry-type'], 'LineString'], ['!', ['get', 'gladed']]],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': DIFF_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.5, 16, 4.5] } },
    { id: 'trail-glade', type: 'line', source: 'trails',
      filter: ['all', ['==', ['geometry-type'], 'LineString'], ['get', 'gladed']],
      paint: { 'line-color': DIFF_COLOR, 'line-dasharray': [1.5, 1.2],
        'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.5, 16, 4.5] } },

    { id: 'lift-casing', type: 'line', source: 'lifts',
      paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3, 16, 6] } },
    { id: 'lift-line', type: 'line', source: 'lifts',
      paint: { 'line-color': '#d62828', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.5, 16, 3] } },

    { id: 'trail-labels', type: 'symbol', source: 'trails', minzoom: 14,
      layout: { 'symbol-placement': 'line', 'text-field': ['coalesce', ['get', 'name'], ''],
        'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-max-angle': 35 },
      paint: { 'text-color': '#1d2733', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 } },
    { id: 'lift-labels', type: 'symbol', source: 'lifts', minzoom: 13,
      layout: { 'symbol-placement': 'line-center', 'text-field': ['coalesce', ['get', 'name'], ''],
        'text-font': ['Noto Sans Regular'], 'text-size': 12 },
      paint: { 'text-color': '#9b1111', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 } },
  ],
  terrain: { source: 'terrain', exaggeration: 1 },
  sky: { 'sky-color': '#a9c8e8', 'horizon-color': '#e6eef5', 'fog-color': '#e6eef5',
    'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.2 },
};

const [w, s, e, n] = meta.bounds;
const startView = { center: [meta.summit.lon + 0.012, meta.summit.lat - 0.012], zoom: 13.6, pitch: 62, bearing: -35 };

const map = new maplibregl.Map({
  container: 'map', style, ...startView, maxPitch: 85,
  maxBounds: meta.context_bounds,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showCompass: true }), 'top-right');
map.addControl(new maplibregl.TerrainControl({ source: 'terrain', exaggeration: 1 }), 'top-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-left');

// --- runs and lifts --------------------------------------------------------
map.on('load', async () => {
  const missing = [];
  for (const name of ['trails', 'lifts']) {
    try {
      const r = await fetch(`data/${name}.geojson`);
      if (!r.ok) throw new Error(r.status);
      map.getSource(name).setData(await r.json());
    } catch {
      missing.push(name);
    }
  }
  if (missing.length) status(`No ${missing.join(' or ')} data yet. Run prep/prep_data.py to fetch them from OpenStreetMap.`);
});

// --- popups ----------------------------------------------------------------
const M2FT = 3.28084;
const ft = (m) => (m == null ? '–' : `${Math.round(m * M2FT).toLocaleString()} ft`);
const DIFF_LABEL = { green: 'Easier', blue: 'More difficult', black: 'Most difficult',
  double_black: 'Expert', unknown: 'Not rated in OSM' };

function popupHtml(p, isLift) {
  const rows = isLift
    ? [['Type', p.aerialway], ['Seats', p.occupancy || '–'], ['Length', ft(p.length_m)], ['Vertical', ft(p.vertical_m)]]
    : [['Rating', DIFF_LABEL[p.difficulty] + (p.gladed ? ' (glade)' : '')], ['Length', ft(p.length_m)],
      ['Vertical', ft(p.vertical_m)], ['Avg grade', p.avg_grade_pct != null ? `${p.avg_grade_pct}%` : '–'],
      ['Steepest 30 m', p.max_grade_pct != null ? `${p.max_grade_pct}%` : '–']];
  return `<h3>${p.name || (isLift ? 'Unnamed lift' : 'Unnamed run')}</h3><table>${
    rows.map(([k, v]) => `<tr><td>${k}</td><td><b>${v}</b></td></tr>`).join('')}</table>`;
}

const clickable = ['trail-line', 'trail-glade', 'trail-areas', 'lift-line'];
for (const id of clickable) {
  map.on('click', id, (ev) => {
    const f = ev.features[0];
    new maplibregl.Popup({ maxWidth: '260px' }).setLngLat(ev.lngLat)
      .setHTML(popupHtml(f.properties, f.layer.id.startsWith('lift'))).addTo(map);
  });
  map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; });
}

// --- panel controls ----------------------------------------------------------
$('exag').addEventListener('input', (ev) => {
  const v = Number(ev.target.value);
  $('exagVal').textContent = `${v.toFixed(1)}×`;
  map.setTerrain({ source: 'terrain', exaggeration: v });
});
$('sat').addEventListener('change', (ev) => {
  const on = ev.target.checked;
  map.setLayoutProperty('satellite', 'visibility', on ? 'visible' : 'none');
  map.setPaintProperty('hillshade', 'hillshade-exaggeration', on ? 0.25 : 0.6);
});
$('labels').addEventListener('change', (ev) => {
  for (const id of ['trail-labels', 'lift-labels']) {
    map.setLayoutProperty(id, 'visibility', ev.target.checked ? 'visible' : 'none');
  }
});
$('reset').addEventListener('click', () => map.flyTo({ ...startView, duration: 1500 }));

// Slow orbit around the current center; any user drag stops it.
let orbiting = false;
function orbitStep() {
  if (!orbiting) return;
  map.rotateTo((map.getBearing() + 12) % 360, { duration: 1000, easing: (t) => t });
  map.once('moveend', orbitStep);
}
function setOrbit(on) {
  orbiting = on;
  $('orbit').classList.toggle('on', on);
  $('orbit').textContent = on ? 'Stop' : 'Orbit';
  if (on) orbitStep(); else map.stop();
}
$('orbit').addEventListener('click', () => setOrbit(!orbiting));
map.on('mousedown', () => orbiting && setOrbit(false));
map.on('touchstart', () => orbiting && setOrbit(false));

// --- Spencer's GPS days -----------------------------------------------------
// GUESS: one color per recording; a palette that stays readable over white snow and satellite.
const DAY_COLORS = ['#8e24aa', '#e65100', '#00897b', '#c2185b', '#3949ab',
  '#6d4c41', '#00acc1', '#7cb342', '#f4511e', '#5e35b1', '#d81b60', '#039be5'];

async function loadDays() {
  let index;
  try {
    const r = await fetch('data/tracks/index.json');
    if (!r.ok) return;
    index = await r.json();
  } catch { return; }
  $('daysCount').textContent = `(${index.length})`;
  const list = $('dayList');
  index.forEach((day, i) => {
    const color = DAY_COLORS[i % DAY_COLORS.length];
    const src = `day-${i}`;
    map.addSource(src, { type: 'geojson', data: `data/${day.file}` });
    map.addLayer({ id: `${src}-lift`, type: 'line', source: src,
      filter: ['==', ['get', 'mode'], 'lift'],
      layout: { 'line-cap': 'round' },
      paint: { 'line-color': color, 'line-width': 2, 'line-dasharray': [0.3, 2], 'line-opacity': 0.9 } },
    'trail-labels');
    map.addLayer({ id: `${src}-run`, type: 'line', source: src,
      filter: ['==', ['get', 'mode'], 'run'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': color, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 2, 16, 4],
        'line-opacity': 0.9 } }, 'trail-labels');
    for (const kind of ['run', 'lift']) {
      const id = `${src}-${kind}`;
      map.on('click', id, (ev) => {
        const p = ev.features[0].properties;
        const t = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        const rows = kind === 'run'
          ? [['Run', `#${p.run_number}`], ['Time', `${t(p.start)} (${Math.round(p.duration_s / 60)} min)`],
            ['Vertical', ft(p.vertical_m)], ['Distance', ft(p.length_m)], ['Top speed', `${p.max_speed_mph} mph`],
            ['Steepest 30 m', p.max_grade_pct != null ? `${p.max_grade_pct}%` : '–']]
          : [['Lift ride', t(p.start)], ['Duration', `${Math.round(p.duration_s / 60)} min`], ['Vertical', ft(p.vertical_m)]];
        new maplibregl.Popup({ maxWidth: '260px' }).setLngLat(ev.lngLat)
          .setHTML(`<h3>${day.title}${day.session ? ` (session ${day.session})` : ''}</h3><table>${
            rows.map(([k, v]) => `<tr><td>${k}</td><td><b>${v}</b></td></tr>`).join('')}</table>`).addTo(map);
      });
      map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; });
    }
    const li = document.createElement('li');
    li.innerHTML = `<input type="checkbox" checked><span class="dot" style="background:${color}"></span>
      <span>${day.title}${day.session ? ` <i>#${day.session}</i>` : ''}<br>
      <span class="stats">${day.runs} runs · ${Math.round(day.vertical_m * M2FT).toLocaleString()} ft · ${day.top_speed_mph} mph top</span></span>`;
    const box = li.querySelector('input');
    box.addEventListener('change', () => {
      for (const k of ['run', 'lift']) map.setLayoutProperty(`${src}-${k}`, 'visibility', box.checked ? 'visible' : 'none');
    });
    list.appendChild(li);
  });
  const setAll = (on) => list.querySelectorAll('input').forEach((b) => {
    if (b.checked !== on) { b.checked = on; b.dispatchEvent(new Event('change')); }
  });
  $('allDays').addEventListener('click', () => setAll(true));
  $('noDays').addEventListener('click', () => setAll(false));
}
map.on('load', loadDays);

window.map = map; // handy for poking at it in the browser console
