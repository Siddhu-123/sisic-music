import { displayTrackTitle } from '../../services/titleClean.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronUp, Hand, Layers, ListPlus, LocateFixed, Minus, Play, Plus, Rotate3d, SlidersHorizontal, X } from 'lucide-react';
import {
  buildGalaxy,
  computeGalaxyAsync,
  describeGalaxyTrackAndTransition,
  formatNextPathValue,
  formatSimilarity,
  getCachedGalaxy,
  getCachedGalaxyTasteOverlay,
  getSourceSong,
  selectNextConstellationSongs,
  setCachedGalaxy,
} from '../../services/galaxyService.js';
import { songLinkProps } from '../songActions.js';
import { FEEL_WORDS, songTraits } from '../../services/regionLabels.js';
import { formatPercentile } from '../../services/matchCalibration.js';
import { useCompactLayout } from '../../hooks/useCompactLayout.js';
import { PhoneSheet } from '../PhoneLayout.jsx';
import { AsyncArtworkImage } from '../AsyncArtworkImage.jsx';
import '../../galaxy.css';

const MAX_CLUSTER_SONGS = 5000;
// The poster inks from theme.css, as the shader needs numbers.
const CLUSTER_COLORS = ['#f5b52e', '#ef7a5a', '#6fc7a4', '#7fb6e8', '#e99bbf', '#d9cf8a', '#a99fe6', '#58b9c4'];
const HIT_RADIUS_PX = 28;
// Points sit inside the unit sphere; at nearest depth perspective magnifies by 2.7 / 1.7.
const MAP_SCALE = 0.39;
const MIN_ZOOM = 0.45;
const MAX_ZOOM = 8.0;
const MAX_PAN = 3.5;
const clampZoom = value => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
const clampPan = value => Math.max(-MAX_PAN, Math.min(MAX_PAN, value));
const PERF_STORAGE_KEY = 'sisic_galaxy_perf';
const EMPTY_ARRAY = Object.freeze([]);
const EMPTY_GALAXY = Object.freeze({ mode: 'metadata', audio: null, excluded: 0, points: EMPTY_ARRAY, clusters: EMPTY_ARRAY });
const categoriesCache = new WeakMap();

const PERF_PRESETS = Object.freeze({
  eco: { label: 'Battery saver', fps: 0, dprCap: 2, simple: 1 },
  balanced: { label: '30 fps', fps: 30, dprCap: 1.5, simple: 0 },
  full: { label: '60 fps', fps: 60, dprCap: 2, simple: 0 },
});

const STATUS_META = Object.freeze({
  playing: { label: 'Now playing', tone: 'playing' },
  rising: { label: 'Rising interest', tone: 'rising' },
  core: { label: 'In your taste', tone: 'core' },
  fading: { label: 'Fading', tone: 'fading' },
  skipped: { label: 'Skipped often', tone: 'fading' },
  dim: { label: 'Outside your usual', tone: 'dim' },
});

const clusterColor = clusterId => CLUSTER_COLORS[clusterId % CLUSTER_COLORS.length];

function readInitialPerfMode() {
  try {
    const saved = window.localStorage?.getItem(PERF_STORAGE_KEY);
    if (saved && PERF_PRESETS[saved]) return saved;
  } catch { /* ignore storage restrictions */ }
  return 'eco';
}

function buildCurvedArcVertices(fromPoint, toPoint, segments = 20) {
  if (!fromPoint || !toPoint || fromPoint.songKey === toPoint.songKey) return new Float32Array(0);
  const verts = new Float32Array((segments + 1) * 3);
  const progress = new Float32Array(segments + 1);
  const mx = (fromPoint.x + toPoint.x) * 0.5;
  const my = (fromPoint.y + toPoint.y) * 0.5;
  const mz = (fromPoint.z + toPoint.z) * 0.5;
  const dist = Math.hypot(toPoint.x - fromPoint.x, toPoint.y - fromPoint.y, toPoint.z - fromPoint.z);
  const norm = Math.hypot(mx, my, mz) || 1;
  const lift = Math.min(0.45, dist * 0.28);
  const cx = mx + (mx / norm) * lift;
  const cy = my + (my / norm) * lift + lift * 0.35;
  const cz = mz + (mz / norm) * lift;

  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const inv = 1 - t;
    verts[i * 3] = inv * inv * fromPoint.x + 2 * inv * t * cx + t * t * toPoint.x;
    verts[i * 3 + 1] = inv * inv * fromPoint.y + 2 * inv * t * cy + t * t * toPoint.y;
    verts[i * 3 + 2] = inv * inv * fromPoint.z + 2 * inv * t * cz + t * t * toPoint.z;
    progress[i] = t;
  }
  return { verts, progress, count: segments + 1 };
}

// Matches the vertex shader: subtracts cameraOffset in world space, rotates, then projects (first-person POV or overview).
/** Turns the globe so that this point faces the viewer, in the middle. */
function facingRotation(point) {
  const across = Math.hypot(point.x, point.z);
  return { y: Math.atan2(-point.x, -point.z), x: Math.max(-1, Math.min(1, -Math.atan2(point.y, across || 0.001))) };
}

function screenPosition(point, width, height, zoom, rotation, camOffset, pan = { x: 0, y: 0 }, pov = false) {
  const lx = point.x - camOffset.x;
  const ly = point.y - camOffset.y;
  const lz = point.z - camOffset.z;
  const cosY = Math.cos(rotation.y);
  const sinY = Math.sin(rotation.y);
  const rotatedX = lx * cosY - lz * sinY;
  const rotatedZ = lx * sinY + lz * cosY;
  const cosX = Math.cos(rotation.x);
  const sinX = Math.sin(rotation.x);
  const rotatedY = ly * cosX - rotatedZ * sinX;
  const finalZ = ly * sinX + rotatedZ * cosX;
  if (pov) {
    if (finalZ <= 0.04) return null;
    const scale = (Math.min(width, height) * 0.5 * 1.15 * zoom) / finalZ;
    const panDepth = Math.max(0.2, finalZ);
    return {
      x: (width / 2) + (rotatedX + (pan?.x || 0) * panDepth) * scale,
      y: (height / 2) - (rotatedY + (pan?.y || 0) * panDepth) * scale,
      depth: finalZ,
    };
  }
  const perspective = 2.7 / (2.7 + finalZ);
  const scale = Math.min(width, height) * MAP_SCALE * zoom * perspective;
  return {
    x: (width / 2) + (rotatedX + (pan?.x || 0)) * scale,
    y: (height / 2) - (rotatedY + (pan?.y || 0)) * scale,
    depth: finalZ,
  };
}

function shader(gl, type, source) {
  const handle = gl.createShader(type);
  gl.shaderSource(handle, source);
  gl.compileShader(handle);
  if (!gl.getShaderParameter(handle, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(handle);
    gl.deleteShader(handle);
    throw new Error(message || 'WebGL shader failed to compile.');
  }
  return handle;
}

function createProgram(gl, vertexSrc, fragmentSrc) {
  const vertex = shader(gl, gl.VERTEX_SHADER, vertexSrc);
  const fragment = shader(gl, gl.FRAGMENT_SHADER, fragmentSrc);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    throw new Error('WebGL program failed to link.');
  }
  return program;
}

const SHARED_PROJECTION = `
  vec4 projectStar(vec3 pos, vec3 camOffset, vec2 pan, float rx, float ry, float zoom, float aspect, float pov) {
    vec3 l = pos - camOffset;
    float cosY = cos(ry);
    float sinY = sin(ry);
    vec3 p = vec3(l.x * cosY - l.z * sinY, l.y, l.x * sinY + l.z * cosY);
    float cosX = cos(rx);
    float sinX = sin(rx);
    p = vec3(p.x, p.y * cosX - p.z * sinX, p.y * sinX + p.z * cosX);
    if (pov > 0.5) {
      float depth = p.z;
      vec2 shifted = vec2(p.x + pan.x * max(0.2, depth), p.y + pan.y * max(0.2, depth));
      return vec4(
        shifted.x * 1.15 * zoom * min(1.0, 1.0 / aspect),
        shifted.y * 1.15 * zoom * min(1.0, aspect),
        depth * 0.8 - 0.08,
        depth
      );
    }
    float perspective = 2.7 / (2.7 + p.z);
    float s = perspective * zoom * ${(MAP_SCALE * 2).toFixed(3)};
    vec2 shifted = vec2(p.x + pan.x, p.y + pan.y);
    return vec4(shifted.x * s * min(1.0, 1.0 / aspect), shifted.y * s * min(1.0, aspect), p.z * 0.2, perspective);
  }
`;

function createPointProgram(gl) {
  return createProgram(
    gl,
    `
      attribute vec3 a_position;
      attribute vec3 a_color;
      attribute float a_size;
      attribute float a_cluster;
      attribute float a_focus;
      attribute float a_delta;
      attribute float a_current;
      attribute float a_in_category;
      uniform vec3 u_camera_offset;
      uniform vec2 u_pan;
      uniform float u_rotation_x;
      uniform float u_rotation_y;
      uniform float u_zoom;
      uniform float u_aspect;
      uniform float u_pov;
      uniform float u_focus;
      uniform float u_has_category;
      uniform float u_mode;
      uniform float u_time;
      uniform float u_simple;
      uniform float u_scale;
      varying vec3 v_color;
      varying float v_alpha;
      varying float v_glow;
      varying float v_current;
      varying float v_simple;
      ${SHARED_PROJECTION}
      void main() {
        vec4 proj = projectStar(a_position, u_camera_offset, u_pan, u_rotation_x, u_rotation_y, u_zoom, u_aspect, u_pov);
        if (u_pov > 0.5 && proj.w <= 0.04) {
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          gl_PointSize = 0.0;
          return;
        }
        gl_Position = u_pov > 0.5 ? proj : vec4(proj.xyz, 1.0);
        float perspective = u_pov > 0.5
          ? clamp(1.15 / max(0.05, proj.w), 0.4, 2.4)
          : clamp(proj.w, 0.35, 2.2);
        bool clusterMuted = (u_focus >= 0.0 && abs(a_cluster - u_focus) > 0.5)
          || (u_has_category > 0.5 && a_in_category < 0.5);
        float twinkle = u_simple > 0.5 ? 1.0 : (1.0 + 0.14 * sin(u_time * 2.4 + a_position.x * 11.0 + a_position.z * 7.0));
        float focusCurve = smoothstep(0.14, 0.94, a_focus);

        vec3 baseColor = a_color;
        float alpha = 0.9;
        float sizeScale = 1.0;
        float glow = 0.55;

        if (u_mode < 0.5) {
          alpha = mix(0.26, 1.0, focusCurve);
          sizeScale = mix(0.58, 1.48, focusCurve) * (a_focus > 0.66 ? twinkle : 1.0);
          glow = mix(0.22, 0.92, focusCurve);
          vec3 mutedTone = vec3(0.38, 0.46, 0.42);
          baseColor = mix(mutedTone, a_color, mix(0.32, 1.0, focusCurve));
          if (a_delta > 0.24) {
            baseColor = mix(baseColor, vec3(0.96, 0.71, 0.18), 0.2 * focusCurve);
          }
        } else if (u_mode < 1.5) {
          float rise = smoothstep(0.12, 0.85, a_delta);
          float fade = smoothstep(-0.12, -0.85, a_delta);
          vec3 risingColor = vec3(0.96, 0.71, 0.18);
          vec3 coreColor = vec3(0.86, 0.90, 0.80);
          vec3 fadeColor = vec3(0.36, 0.44, 0.40);
          baseColor = mix(coreColor, risingColor, rise);
          baseColor = mix(baseColor, fadeColor, fade * 0.85 + (1.0 - focusCurve) * 0.45);
          float shiftEnergy = max(rise, focusCurve * (1.0 - fade) * 0.78);
          alpha = mix(0.22, 1.0, shiftEnergy);
          sizeScale = mix(0.56, 1.62, max(rise, focusCurve * 0.7)) * (rise > 0.35 ? twinkle : 1.0);
          glow = mix(0.2, 0.98, max(rise, focusCurve * 0.75));
        }

        // Far stars are dimmer, so the ball of songs reads as a ball.
        if (u_pov < 0.5) alpha *= mix(0.42, 1.0, smoothstep(0.74, 1.4, perspective));
        if (clusterMuted) {
          alpha *= 0.14;
          sizeScale *= 0.65;
          glow *= 0.3;
        }
        if (a_current > 0.5) {
          alpha = 1.0;
          sizeScale = 1.38 + (u_simple > 0.5 ? 0.0 : 0.18 * sin(u_time * 3.4));
          glow = 1.0;
          baseColor = vec3(1.0);
        }

        gl_PointSize = a_size * (0.45 + perspective * 0.75) * sizeScale * u_scale;
        v_color = baseColor;
        v_alpha = alpha;
        v_glow = glow;
        v_current = a_current;
        v_simple = u_simple;
      }
    `,
    `
      precision mediump float;
      varying vec3 v_color;
      varying float v_alpha;
      varying float v_glow;
      varying float v_current;
      varying float v_simple;
      void main() {
        vec2 p = gl_PointCoord - vec2(0.5);
        float edge = length(p);
        if (edge > 0.5) discard;
        if (v_simple > 0.5) {
          float disc = 1.0 - smoothstep(0.36, 0.5, edge);
          gl_FragColor = vec4(v_color, disc * v_alpha);
          return;
        }
        float core = 1.0 - smoothstep(0.05, 0.17, edge);
        float halo = exp(-edge * 5.2) * (0.58 + 0.55 * v_glow);
        float spikeH = exp(-abs(p.y) * 26.0) * exp(-abs(p.x) * 6.5);
        float spikeV = exp(-abs(p.x) * 26.0) * exp(-abs(p.y) * 6.5);
        float flare = (spikeH + spikeV) * smoothstep(0.42, 1.0, v_glow) * 0.68;
        float ring = v_current > 0.5 ? (1.0 - smoothstep(0.0, 0.055, abs(edge - 0.36))) * 0.85 : 0.0;
        float intensity = clamp(max(core, max(halo, ring)) + flare, 0.0, 1.0);
        vec3 col = mix(v_color, vec3(1.0), clamp(core * 0.48 + flare * 0.55 + ring * 0.5, 0.0, 0.92));
        gl_FragColor = vec4(col, clamp(intensity * v_alpha, 0.0, 1.0));
      }
    `,
  );
}

function createEdgeProgram(gl) {
  return createProgram(
    gl,
    `
      attribute vec3 a_position;
      attribute float a_strength;
      uniform vec3 u_camera_offset;
      uniform vec2 u_pan;
      uniform float u_rotation_x;
      uniform float u_rotation_y;
      uniform float u_zoom;
      uniform float u_aspect;
      uniform float u_pov;
      uniform vec3 u_line_color;
      uniform float u_progress;
      varying float v_strength;
      varying float v_t;
      varying vec3 v_color;
      varying float v_progress;
      ${SHARED_PROJECTION}
      void main() {
        vec4 proj = projectStar(a_position, u_camera_offset, u_pan, u_rotation_x, u_rotation_y, u_zoom, u_aspect, u_pov);
        gl_Position = u_pov > 0.5 ? proj : vec4(proj.xyz, 1.0);
        v_strength = a_strength;
        v_t = a_strength;
        v_color = u_line_color;
        v_progress = u_progress;
      }
    `,
    `
      precision mediump float;
      varying float v_strength;
      varying float v_t;
      varying vec3 v_color;
      varying float v_progress;
      void main() {
        float vis = v_progress < 0.0 ? v_strength * 0.34 : smoothstep(v_t - 0.08, v_t, v_progress) * 0.92;
        if (v_progress >= 0.0 && v_t > v_progress) discard;
        gl_FragColor = vec4(v_color, vis);
      }
    `,
  );
}


export function ConstellationView({
  songs = [],
  gemmaVectors = null,
  playbackEvents = [],
  likedSongKeys = [],
  currentSong,
  isPlaying = false,
  isQueueOpen = false,
  libraryStats = null,
  onPlaySong,
  onAddToQueue,
  onAddAllToQueue,
  onPlayCluster,
  onGoToArtist,
  onGoToGenre,
}) {
  const canvasRef = useRef(null);
  const ringRef = useRef(null);
  const playingRef = useRef(null);
  const pickedRef = useRef(null);
  const labelsRef = useRef(null);
  const keyboardActiveRef = useRef(false);
  const updateRingRef = useRef(() => {});
  const [focusedKey, setFocusedKey] = useState(null);
  const [keyboardActive, setKeyboardActive] = useState(false);
  const wrapperRef = useRef(null);
  const popoverRef = useRef(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const rotationRef = useRef({ x: 0.08, y: 0.0 });
  const targetRotYRef = useRef(null);
  const targetRotXRef = useRef(null);
  const camCurrentRef = useRef({ x: 0, y: 0, z: 0 });
  const camTargetRef = useRef({ x: 0, y: 0, z: 0 });
  const povRef = useRef(false);
  const panRef = useRef({ x: 0, y: 0 });
  const panTargetRef = useRef({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const targetZoomRef = useRef(1);
  const dragModeRef = useRef('orbit');
  const spacePressedRef = useRef(false);
  const activePointersRef = useRef(new Map());
  const pinchRef = useRef(null);
  const zoomSyncRafRef = useRef(0);
  const focusRef = useRef(-1);
  const categoryRef = useRef('');
  const categorySetRef = useRef(null);
  const categoryBufferRef = useRef(null);
  const modeRef = useRef(0);
  const perfRef = useRef('balanced');
  const pathProgressRef = useRef(1);
  const dragRef = useRef(null);
  const redrawRef = useRef(() => {});
  const movedRef = useRef(false);
  const songTrackerRef = useRef({ prevKey: '', currentKey: '' });

  const [hoveredSong, setHoveredSong] = useState(null);
  const [tooltipPos, setTooltipPos] = useState({ x: 0, y: 0 });
  const [zoomPct, setZoomPct] = useState(100);
  const lastZoomPctRef = useRef(100);
  const [dragMode, setDragMode] = useState('orbit');
  const [spacePanActive, setSpacePanActive] = useState(false);
  const [isPanDragging, setIsPanDragging] = useState(false);
  const [filterMode, setFilterMode] = useState('all');
  const [spacePreference, setSpacePreference] = useState('auto'); // 'auto' | 'metadata'
  const [highlightMode, setHighlightMode] = useState('focus'); // 'focus' | 'shift' | 'all'
  const [hoveredClusterId, setHoveredClusterId] = useState(-1);
  const [selectedClusterId, setSelectedClusterId] = useState(-1);
  const [selectedCategory, setSelectedCategory] = useState('');
  const [selectedKey, setSelectedKey] = useState(''); // the star last tapped, not necessarily playing
  const [followPlaying, setFollowPlaying] = useState(true);
  const [povMode, setPovMode] = useState(false);
  const [perfMode, setPerfMode] = useState(readInitialPerfMode);
  const [prevTrackKey, setPrevTrackKey] = useState('');
  const [webglReady, setWebglReady] = useState(true);
  const effectivePopoverOpen = popoverOpen && !isQueueOpen;

  useEffect(() => {
    if (!effectivePopoverOpen) return undefined;
    const handlePointerDown = event => {
      if (popoverRef.current && !popoverRef.current.contains(event.target)) {
        setPopoverOpen(false);
      }
    };
    const handleKeyDown = event => {
      if (event.key === 'Escape') setPopoverOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [effectivePopoverOpen]);

  const syncZoomPct = nextZoom => {
    const nextPct = Math.round(nextZoom * 100);
    if (nextPct !== lastZoomPctRef.current) {
      lastZoomPctRef.current = nextPct;
      setZoomPct(nextPct);
    }
  };

  const activeFocusCluster = selectedClusterId >= 0 ? selectedClusterId : hoveredClusterId;
  const hasUnreadyLoaded = useMemo(() => songs.some(song => !song.driveFileId), [songs]);
  const totalReadyCount = libraryStats?.ready ?? songs.length;
  const eligibleSongs = useMemo(
    () => (filterMode === 'ready' ? songs.filter(song => song.driveFileId) : songs),
    [filterMode, songs],
  );
  const isCapped = eligibleSongs.length > MAX_CLUSTER_SONGS;
  const filteredSongs = useMemo(() => {
    if (!isCapped) return eligibleSongs;
    const limited = eligibleSongs.slice(0, MAX_CLUSTER_SONGS);
    if (currentSong && !limited.some(song => song.songKey === currentSong.songKey)) limited[limited.length - 1] = currentSong;
    return limited;
  }, [currentSong, eligibleSongs, isCapped]);

  const cappedTailKey = isCapped ? (filteredSongs[filteredSongs.length - 1]?.songKey || '') : '';
  const cacheKeyContext = useMemo(
    () => ({ sourceSongs: songs, filterMode, cappedTailKey }),
    [cappedTailKey, filterMode, songs],
  );
  const cachedGalaxy = useMemo(() => (
    filteredSongs.length === 0
      ? EMPTY_GALAXY
      : getCachedGalaxy(filteredSongs, { preference: spacePreference, gemmaVectors, cacheKeyContext })
  ), [cacheKeyContext, filteredSongs, gemmaVectors, spacePreference]);

  const [asyncGalaxyState, setAsyncGalaxyState] = useState(null);
  useEffect(() => {
    if (cachedGalaxy || filteredSongs.length === 0) return undefined;
    let cancelled = false;
    computeGalaxyAsync(filteredSongs, { preference: spacePreference, gemmaVectors, cacheKeyContext })
      .then(result => {
        if (cancelled) return;
        setAsyncGalaxyState({
          songs: filteredSongs,
          songsLength: filteredSongs.length,
          gemmaVectors,
          vectorsSize: gemmaVectors?.size ?? 0,
          preference: spacePreference,
          galaxy: result,
        });
      })
      .catch(error => {
        if (cancelled) return;
        console.warn('Galaxy worker compute failed, falling back:', error);
        const fallback = buildGalaxy(filteredSongs, { preference: spacePreference, gemmaVectors });
        setCachedGalaxy(filteredSongs, { preference: spacePreference, gemmaVectors, cacheKeyContext }, fallback);
        setAsyncGalaxyState({
          songs: filteredSongs,
          songsLength: filteredSongs.length,
          gemmaVectors,
          vectorsSize: gemmaVectors?.size ?? 0,
          preference: spacePreference,
          galaxy: fallback,
        });
      });
    return () => { cancelled = true; };
  }, [cacheKeyContext, cachedGalaxy, filteredSongs, gemmaVectors, spacePreference]);

  const isAsyncMatch = Boolean(
    asyncGalaxyState
    && asyncGalaxyState.songs === filteredSongs
    && asyncGalaxyState.songsLength === filteredSongs.length
    && asyncGalaxyState.gemmaVectors === gemmaVectors
    && asyncGalaxyState.vectorsSize === (gemmaVectors?.size ?? 0)
    && asyncGalaxyState.preference === spacePreference
  );
  const galaxy = cachedGalaxy || (isAsyncMatch ? asyncGalaxyState.galaxy : null) || asyncGalaxyState?.galaxy || null;
  const isCompact = useCompactLayout();
  const [phoneSheet, setPhoneSheet] = useState(''); // '' | 'regions' | 'options' | 'song' (phones only)
  const isGalaxyReady = Boolean(galaxy);
  const points = galaxy?.points || EMPTY_ARRAY;
  const clusters = galaxy?.clusters || EMPTY_ARRAY;
  const galaxyMode = galaxy?.mode || 'metadata';
  const clusterById = useMemo(() => new Map(clusters.map(cluster => [cluster.clusterId, cluster])), [clusters]);

  const focusedPoint = points.find(point => point.songKey === focusedKey) || points[0];
  const currentPoint = useMemo(
    () => points.find(point => point.songKey === currentSong?.songKey) || null,
    [currentSong?.songKey, points],
  );
  const selectedPoint = useMemo(
    () => (selectedKey ? points.find(point => point.songKey === selectedKey) || null : null),
    [points, selectedKey],
  );
  // Region names float at the middle of their stars, biggest region first. A region with nothing clear in common has none.
  const regionLabels = useMemo(() => clusters.filter(cluster => cluster.label).map(cluster => {
    const count = cluster.songs.length || 1;
    const sum = cluster.songs.reduce((acc, song) => ({ x: acc.x + song.x, y: acc.y + song.y, z: acc.z + song.z }), { x: 0, y: 0, z: 0 });
    return { clusterId: cluster.clusterId, label: cluster.label, count, x: sum.x / count, y: sum.y / count, z: sum.z / count };
  }).sort((left, right) => right.count - left.count), [clusters]);

  // Everything drawn over the canvas (rings, region names) follows the camera from here.
  useEffect(() => {
    const update = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      const project = point => screenPosition(point, width, height, zoomRef.current, rotationRef.current, camCurrentRef.current, panRef.current, povRef.current);
      const place = (element, point) => {
        if (!element) return;
        const position = point && project(point);
        element.style.opacity = position ? '1' : '0';
        if (position) element.style.transform = `translate(${position.x.toFixed(1)}px, ${position.y.toFixed(1)}px)`;
        const label = element.firstElementChild;
        // Keep the name inside the map when its star is near an edge.
        const half = label ? label.offsetWidth / 2 + 6 : 0;
        const shift = position && label ? Math.min(Math.max(position.x, half), Math.max(half, width - half)) - position.x : 0;
        if (label) label.style.marginLeft = `${shift.toFixed(1)}px`;
        return position && label ? { x: position.x + shift, y: position.y + 28, starX: position.x, star: position.y, half } : null;
      };
      const overlaps = (left, right) => Math.abs(left.x - right.x) < left.half + right.half && Math.abs(left.y - right.y) < 28;
      place(ringRef.current, focusedPoint);
      const playingLabel = place(playingRef.current, currentPoint);
      const pickedLabel = place(pickedRef.current, selectedPoint);
      const hidePlaying = Boolean(playingLabel && pickedLabel && overlaps(playingLabel, pickedLabel));
      playingRef.current?.classList.toggle('is-unnamed', hidePlaying);

      // Song names win over region names, and region names never touch each other.
      const taken = [pickedLabel, hidePlaying ? null : playingLabel].filter(Boolean)
        .flatMap(label => [label, { x: label.starX, y: label.star, half: 20 }]);
      let named = 0;
      const limit = width < 620 ? 4 : 8;
      regionLabels.forEach((region, index) => {
        const element = labelsRef.current?.children[index];
        if (!element) return;
        const position = focusRef.current >= 0 && focusRef.current !== region.clusterId ? null : project(region);
        const half = element.offsetWidth / 2 + 6;
        const fits = position && named < limit
          && position.x > half && position.x < width - half && position.y > 72 && position.y < height - 72
          && !taken.some(other => overlaps(other, { x: position.x, y: position.y, half }));
        element.style.opacity = fits ? '1' : '0';
        if (!fits) return;
        named += 1;
        taken.push({ x: position.x, y: position.y, half });
        element.style.transform = `translate(${position.x.toFixed(1)}px, ${position.y.toFixed(1)}px) translate(-50%, -50%)`;
      });
    };
    updateRingRef.current = update;
    update();
    redrawRef.current();
  }, [currentPoint, focusedPoint, keyboardActive, regionLabels, selectedPoint]);

  const playSong = song => {
    setSelectedKey('');
    onPlaySong?.(song);
  };

  const handleMapKeyDown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter'].includes(event.key) || !focusedPoint) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Enter') {
      if (event.shiftKey) onAddToQueue?.(focusedPoint);
      else playSong(focusedPoint);
      return;
    }
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const origin = screenPosition(focusedPoint, rect.width, rect.height, zoomRef.current, rotationRef.current, camCurrentRef.current, panRef.current, povRef.current);
    if (!origin) return;
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    let nearest;
    let distance = Infinity;
    for (const point of points) {
      if (point === focusedPoint) continue;
      const position = screenPosition(point, rect.width, rect.height, zoomRef.current, rotationRef.current, camCurrentRef.current, panRef.current, povRef.current);
      if (!position) continue;
      const dx = position.x - origin.x;
      const dy = position.y - origin.y;
      const candidateDistance = Math.hypot(dx, dy);
      if (dx * direction[0] + dy * direction[1] > 0 && candidateDistance < distance) {
        nearest = point;
        distance = candidateDistance;
      }
    }
    if (nearest) setFocusedKey(nearest.songKey);
  };

  const categories = useMemo(() => {
    if (!points.length) return EMPTY_ARRAY;
    const cached = categoriesCache.get(points);
    if (cached) return cached;
    const groups = new Map();
    for (const point of points) {
      const { style, feel, language } = songTraits(getSourceSong(point));
      const labels = new Set(
        [...style, ...feel.map(name => FEEL_WORDS[name]), ...language],
      );
      for (const label of labels) {
        if (!groups.has(label)) groups.set(label, { label, songs: [], keys: new Set() });
        const entry = groups.get(label);
        entry.songs.push(point);
        entry.keys.add(point.songKey);
      }
    }
    const result = [...groups.values()]
      .filter(entry => entry.songs.length >= 2)
      .sort((a, b) => b.songs.length - a.songs.length);
    categoriesCache.set(points, result);
    return result;
  }, [points]);

  const selectedCategoryObj = useMemo(
    () => (selectedCategory ? categories.find(c => c.label === selectedCategory) || null : null),
    [categories, selectedCategory],
  );

  // Track previous playing song smoothly whenever currentSong changes.
  useEffect(() => {
    const nextKey = currentSong?.songKey || '';
    if (!nextKey || nextKey === songTrackerRef.current.currentKey) return;
    if (songTrackerRef.current.currentKey) {
      setPrevTrackKey(songTrackerRef.current.currentKey);
      songTrackerRef.current.prevKey = songTrackerRef.current.currentKey;
      pathProgressRef.current = 0;
    }
    songTrackerRef.current.currentKey = nextKey;
  }, [currentSong?.songKey]);

  const prevPoint = useMemo(
    () => (prevTrackKey ? points.find(point => point.songKey === prevTrackKey) || null : null),
    [points, prevTrackKey],
  );
  // The song the cards describe: the star you picked, else what is playing.
  const shownPoint = selectedPoint || currentPoint;
  const shownCluster = shownPoint && clusterById.get(shownPoint.clusterId);
  const pathFrom = selectedPoint && selectedPoint !== currentPoint ? currentPoint : prevPoint;
  const anchorSong = selectedPoint || currentSong;

  const tasteOverlay = useMemo(() => getCachedGalaxyTasteOverlay(points, {
    mode: galaxyMode,
    gemmaVectors,
    playbackEvents,
    likedSongKeys,
    currentSong: anchorSong,
  }), [anchorSong, galaxyMode, gemmaVectors, likedSongKeys, playbackEvents, points]);

  const trackProfile = useMemo(() => describeGalaxyTrackAndTransition(shownPoint, {
    prevPoint: pathFrom,
    cluster: shownCluster,
    gemmaVectors,
    points,
  }), [gemmaVectors, pathFrom, points, shownCluster, shownPoint]);

  const topGlowingSongs = useMemo(() => selectNextConstellationSongs({
    points,
    metricsByKey: tasteOverlay.metricsByKey,
    currentSong: anchorSong,
    anchorSongKey: tasteOverlay.anchorSongKey,
    selectedClusterId,
    highlightMode,
    hasSignal: tasteOverlay.hasSignal,
    limit: 5,
  }), [anchorSong, highlightMode, points, selectedClusterId, tasteOverlay.anchorSongKey, tasteOverlay.hasSignal, tasteOverlay.metricsByKey]);

  const transitionArc = useMemo(
    () => buildCurvedArcVertices(prevPoint, currentPoint, 22),
    [currentPoint, prevPoint],
  );

  useEffect(() => {
    povRef.current = povMode;
    redrawRef.current();
  }, [povMode]);

  // Fly camera in 3D space toward current song (or selected cluster centroid when isolated).
  useEffect(() => {
    const computePovPose = (target, standoff) => {
      const len = Math.hypot(target.x, target.y, target.z);
      const dir = len > 0.05
        ? { x: target.x / len, y: target.y / len, z: target.z / len }
        : { x: 0, y: 0, z: 1 };
      return {
        eye: {
          x: target.x - dir.x * standoff,
          y: target.y - dir.y * standoff,
          z: target.z - dir.z * standoff,
        },
        rotY: Math.atan2(dir.x, dir.z),
        rotX: Math.atan2(dir.y, Math.hypot(dir.x, dir.z)),
      };
    };

    const focusGroupPoints = selectedClusterId >= 0
      ? (clusterById.get(selectedClusterId)?.songs || [])
      : (selectedCategoryObj?.songs || []);
    if (focusGroupPoints.length) {
      let sx = 0; let sy = 0; let sz = 0;
      for (const p of focusGroupPoints) { sx += p.x; sy += p.y; sz += p.z; }
      const n = focusGroupPoints.length;
      const centroid = { x: sx / n, y: sy / n, z: sz / n };
      if (povMode) {
        const pose = computePovPose(centroid, 0.42);
        camTargetRef.current = pose.eye;
        targetRotYRef.current = pose.rotY;
        targetRotXRef.current = pose.rotX;
        targetZoomRef.current = 1.05;
      } else {
        const facing = facingRotation(centroid);
        camTargetRef.current = { x: 0, y: 0, z: 0 };
        targetRotYRef.current = facing.y;
        targetRotXRef.current = facing.x;
        targetZoomRef.current = 1.1;
      }
      redrawRef.current();
      return;
    }
    if (followPlaying && currentPoint) {
      if (povMode) {
        const pose = computePovPose(currentPoint, 0.36);
        camTargetRef.current = pose.eye;
        targetRotYRef.current = pose.rotY;
        targetRotXRef.current = pose.rotX;
        targetZoomRef.current = 1.0;
      } else {
        const facing = facingRotation(currentPoint);
        camTargetRef.current = { x: 0, y: 0, z: 0 };
        targetRotYRef.current = facing.y;
        targetRotXRef.current = facing.x;
      }
      redrawRef.current();
    } else if (!followPlaying && selectedClusterId < 0 && !selectedCategoryObj) {
      camTargetRef.current = povMode ? { x: 0, y: 0, z: -0.35 } : { x: 0, y: 0, z: 0 };
      targetRotYRef.current = povMode ? 0 : null;
      targetRotXRef.current = povMode ? 0.08 : null;
      redrawRef.current();
    }
  }, [clusterById, currentPoint, followPlaying, povMode, selectedCategoryObj, selectedClusterId]);

  const modeNumeric = highlightMode === 'focus' ? 0 : highlightMode === 'shift' ? 1 : 2;
  useEffect(() => {
    perfRef.current = perfMode;
    try { window.localStorage?.setItem(PERF_STORAGE_KEY, perfMode); } catch { /* ignore */ }
    redrawRef.current();
  }, [perfMode]);

  // Adjust canvas resolution when DPR budget changes cleanly with perfMode.
  useEffect(() => {
    if (!isGalaxyReady) return undefined;
    const wrapper = wrapperRef.current;
    const updateSize = () => {
      const canvas = canvasRef.current;
      if (!canvas || !wrapper) return;
      const rect = wrapper.getBoundingClientRect();
      const cap = PERF_PRESETS[perfMode]?.dprCap ?? 1.5;
      const pixelRatio = Math.min(cap, window.devicePixelRatio || 1);
      canvas.width = Math.max(1, Math.floor(rect.width * pixelRatio));
      canvas.height = Math.max(1, Math.floor(rect.height * pixelRatio));
      redrawRef.current();
    };
    updateSize();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(updateSize) : null;
    if (observer && wrapper) observer.observe(wrapper);
    else window.addEventListener('resize', updateSize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, [isGalaxyReady, perfMode]);

  useEffect(() => {
    dragModeRef.current = dragMode;
    redrawRef.current();
  }, [dragMode]);

  useEffect(() => () => {
    if (zoomSyncRafRef.current) window.cancelAnimationFrame(zoomSyncRafRef.current);
  }, []);

  useEffect(() => {
    if (!isGalaxyReady) return undefined;
    const wrapper = wrapperRef.current;
    if (!wrapper) return undefined;

    const handleWheel = event => {
      if (event.target?.closest?.('.galaxy-options__panel')) {
        return;
      }
      event.preventDefault();
      const lineFactor = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? 240 : 1;
      const rawDelta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      const dy = rawDelta * lineFactor;
      if (!dy) return;

      const rect = wrapper.getBoundingClientRect();
      const minDim = Math.max(1, Math.min(rect.width, rect.height));
      const cx = (event.clientX - rect.left) - rect.width / 2;
      const cy = -((event.clientY - rect.top) - rect.height / 2);

      const oldZoom = zoomRef.current;
      const sensitivity = event.ctrlKey ? 0.01 : 0.0022;
      const nextZoom = clampZoom(oldZoom * Math.exp(-dy * sensitivity));
      if (Math.abs(nextZoom - oldZoom) < 0.0004) return;

      const invDelta = (1 / nextZoom) - (1 / oldZoom);
      const nextPan = {
        x: clampPan(panRef.current.x + (cx / (minDim * MAP_SCALE)) * invDelta),
        y: clampPan(panRef.current.y + (cy / (minDim * MAP_SCALE)) * invDelta),
      };
      panRef.current = nextPan;
      panTargetRef.current = nextPan;
      zoomRef.current = nextZoom;
      targetZoomRef.current = nextZoom;
      if (!zoomSyncRafRef.current) {
        zoomSyncRafRef.current = window.requestAnimationFrame(() => {
          zoomSyncRafRef.current = 0;
          syncZoomPct(zoomRef.current);
        });
      }
      redrawRef.current();
    };

    const isTypingTarget = target => {
      const tag = target?.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable;
    };

    const handleKeyDown = event => {
      if (isTypingTarget(event.target)) return;
      if (event.code === 'Space' && !spacePressedRef.current) {
        spacePressedRef.current = true;
        setSpacePanActive(true);
        if (wrapper.contains(document.activeElement)) event.preventDefault();
        return;
      }
      if (!wrapper.contains(document.activeElement)) return;
      const panStep = 0.14 / Math.max(0.5, zoomRef.current);
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        panTargetRef.current = { ...panTargetRef.current, x: clampPan(panTargetRef.current.x + panStep) };
        redrawRef.current();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        panTargetRef.current = { ...panTargetRef.current, x: clampPan(panTargetRef.current.x - panStep) };
        redrawRef.current();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        panTargetRef.current = { ...panTargetRef.current, y: clampPan(panTargetRef.current.y - panStep) };
        redrawRef.current();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        panTargetRef.current = { ...panTargetRef.current, y: clampPan(panTargetRef.current.y + panStep) };
        redrawRef.current();
      }
    };

    const handleKeyUp = event => {
      if (event.code === 'Space') {
        spacePressedRef.current = false;
        setSpacePanActive(false);
      }
    };

    wrapper.addEventListener('wheel', handleWheel, { passive: false });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      wrapper.removeEventListener('wheel', handleWheel);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [isGalaxyReady]);

  useEffect(() => { focusRef.current = activeFocusCluster; redrawRef.current(); }, [activeFocusCluster]);
  useEffect(() => {
    categoryRef.current = selectedCategoryObj?.label || '';
    categorySetRef.current = selectedCategoryObj?.keys || null;
    const ref = categoryBufferRef.current;
    if (ref?.gl && ref?.buffer && points.length) {
      const catData = new Float32Array(points.length);
      const keys = categorySetRef.current;
      for (let i = 0; i < points.length; i++) {
        catData[i] = !keys || keys.has(points[i].songKey) ? 1 : 0;
      }
      ref.gl.bindBuffer(ref.gl.ARRAY_BUFFER, ref.buffer);
      ref.gl.bufferData(ref.gl.ARRAY_BUFFER, catData, ref.gl.DYNAMIC_DRAW);
    }
    redrawRef.current();
  }, [points, selectedCategoryObj]);
  useEffect(() => { modeRef.current = modeNumeric; redrawRef.current(); }, [modeNumeric]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !points.length) return undefined;
    let gl;
    try {
      gl = canvas.getContext('webgl', { alpha: true, antialias: false, powerPreference: 'low-power' });
      if (!gl) throw new Error('WebGL is unavailable.');
      const program = createPointProgram(gl);
      const edgeProgram = createEdgeProgram(gl);
      const pointBuffers = [];
      const edgeBuffers = [];
      const arcBuffers = [];

      const bindInto = (targetProgram, bufferList, name, data, size) => {
        const location = gl.getAttribLocation(targetProgram, name);
        if (location < 0) return null;
        const buffer = gl.createBuffer();
        bufferList.push({ buffer, location, size });
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        return buffer;
      };

      const enableAttribs = (bufferList) => {
        for (const item of bufferList) {
          gl.bindBuffer(gl.ARRAY_BUFFER, item.buffer);
          gl.enableVertexAttribArray(item.location);
          gl.vertexAttribPointer(item.location, item.size, gl.FLOAT, false, 0, 0);
        }
      };

      const pointUniforms = Object.fromEntries(
        ['u_camera_offset', 'u_pan', 'u_rotation_x', 'u_rotation_y', 'u_zoom', 'u_aspect', 'u_pov', 'u_focus', 'u_has_category', 'u_mode', 'u_time', 'u_simple', 'u_scale']
          .map(name => [name, gl.getUniformLocation(program, name)]),
      );
      const edgeUniforms = Object.fromEntries(
        ['u_camera_offset', 'u_pan', 'u_rotation_x', 'u_rotation_y', 'u_zoom', 'u_aspect', 'u_pov', 'u_line_color', 'u_progress']
          .map(name => [name, gl.getUniformLocation(edgeProgram, name)]),
      );

      const isCurrent = point => point.songKey === currentSong?.songKey;
      const clusterSizes = new Map(clusters.map(cluster => [cluster.clusterId, cluster.songs.length]));
      const posData = new Float32Array(points.length * 3);
      const colorData = new Float32Array(points.length * 3);
      const sizeData = new Float32Array(points.length);
      const clusterData = new Float32Array(points.length);
      const focusData = new Float32Array(points.length);
      const deltaData = new Float32Array(points.length);
      const currentData = new Float32Array(points.length);
      const catData = new Float32Array(points.length);
      const activeKeys = categorySetRef.current;

      for (let i = 0; i < points.length; i++) {
        const point = points[i];
        const cur = isCurrent(point);
        const metric = tasteOverlay.metricsByKey.get(point.songKey);
        const color = clusterColor(point.clusterId);
        posData[i * 3] = point.x;
        posData[i * 3 + 1] = point.y;
        posData[i * 3 + 2] = point.z;
        colorData[i * 3] = cur ? 1 : parseInt(color.slice(1, 3), 16) / 255;
        colorData[i * 3 + 1] = cur ? 1 : parseInt(color.slice(3, 5), 16) / 255;
        colorData[i * 3 + 2] = cur ? 1 : parseInt(color.slice(5, 7), 16) / 255;
        sizeData[i] = cur ? 8 : 4.8 + Math.min(1.4, (clusterSizes.get(point.clusterId) || 0) / 400);
        clusterData[i] = point.clusterId;
        focusData[i] = metric?.focus ?? 0.65;
        deltaData[i] = metric?.delta ?? 0;
        currentData[i] = cur ? 1 : 0;
        catData[i] = !activeKeys || activeKeys.has(point.songKey) ? 1 : 0;
      }

      bindInto(program, pointBuffers, 'a_position', posData, 3);
      bindInto(program, pointBuffers, 'a_color', colorData, 3);
      bindInto(program, pointBuffers, 'a_size', sizeData, 1);
      bindInto(program, pointBuffers, 'a_cluster', clusterData, 1);
      bindInto(program, pointBuffers, 'a_focus', focusData, 1);
      bindInto(program, pointBuffers, 'a_delta', deltaData, 1);
      bindInto(program, pointBuffers, 'a_current', currentData, 1);
      const catBuffer = bindInto(program, pointBuffers, 'a_in_category', catData, 1);
      categoryBufferRef.current = catBuffer ? { gl, buffer: catBuffer } : null;

      const edges = tasteOverlay.edges || [];
      if (edges.length) {
        const edgePos = new Float32Array(edges.length * 6);
        const edgeStrength = new Float32Array(edges.length * 2);
        edges.forEach(([aIdx, bIdx, strength], e) => {
          const pa = points[aIdx];
          const pb = points[bIdx];
          if (!pa || !pb) return;
          edgePos.set([pa.x, pa.y, pa.z, pb.x, pb.y, pb.z], e * 6);
          edgeStrength.set([strength, strength * 0.45], e * 2);
        });
        bindInto(edgeProgram, edgeBuffers, 'a_position', edgePos, 3);
        bindInto(edgeProgram, edgeBuffers, 'a_strength', edgeStrength, 1);
      }

      const arcCount = transitionArc?.count || 0;
      if (arcCount > 1) {
        bindInto(edgeProgram, arcBuffers, 'a_position', transitionArc.verts, 3);
        bindInto(edgeProgram, arcBuffers, 'a_strength', transitionArc.progress, 1);
      }

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0.035, 0.063, 0.051, 1);

      let frame;
      let previousTime;
      let lastDrawTime = -Infinity;
      const motion = window.matchMedia('(prefers-reduced-motion: reduce)');

      const render = (time = performance.now()) => {
        frame = 0;
        if (document.hidden) { previousTime = undefined; return; }

        const preset = PERF_PRESETS[perfRef.current] || PERF_PRESETS.balanced;
        const minFrameMs = preset.fps > 0 ? (1000 / preset.fps) : 0;
        const dtSec = previousTime !== undefined ? Math.min(0.08, (time - previousTime) / 1000) : 0.016;
        previousTime = time;

        // Smooth camera flight through 3D space toward current song/cluster target & 2D pan reset.
        const step = motion.matches ? 1 : 1 - Math.exp(-dtSec * 3.4);
        const curCam = camCurrentRef.current;
        const tgtCam = camTargetRef.current;
        const camDist = Math.hypot(tgtCam.x - curCam.x, tgtCam.y - curCam.y, tgtCam.z - curCam.z);
        curCam.x += (tgtCam.x - curCam.x) * step;
        curCam.y += (tgtCam.y - curCam.y) * step;
        curCam.z += (tgtCam.z - curCam.z) * step;

        const curPan = panRef.current;
        const tgtPan = panTargetRef.current;
        const panDist = Math.hypot(tgtPan.x - curPan.x, tgtPan.y - curPan.y);
        if (panDist > 0.0005) {
          curPan.x += (tgtPan.x - curPan.x) * step;
          curPan.y += (tgtPan.y - curPan.y) * step;
        } else {
          curPan.x = tgtPan.x;
          curPan.y = tgtPan.y;
        }

        let zoomMoving = false;
        const zoomDiff = targetZoomRef.current - zoomRef.current;
        if (Math.abs(zoomDiff) > 0.004) {
          zoomRef.current += zoomDiff * step;
          zoomMoving = true;
        } else if (zoomRef.current !== targetZoomRef.current) {
          zoomRef.current = targetZoomRef.current;
        }
        syncZoomPct(zoomRef.current);
        const isCloseInspect = povRef.current || zoomRef.current > 1.35 || Math.hypot(curPan.x, curPan.y) > 0.06 || dragModeRef.current === 'pan';
        let rotMoving = false;
        if (!dragRef.current && targetRotYRef.current !== null) {
          const diffY = Math.atan2(
            Math.sin(targetRotYRef.current - rotationRef.current.y),
            Math.cos(targetRotYRef.current - rotationRef.current.y),
          );
          if (Math.abs(diffY) > 0.004) {
            rotationRef.current.y += diffY * step;
            rotMoving = true;
          } else if (!povRef.current) {
            targetRotYRef.current = null; // arrived, so the slow turn can take over
          }
        } else if (!keyboardActiveRef.current && !dragRef.current && !isCloseInspect && !motion.matches && preset.fps > 0) {
          rotationRef.current.y += dtSec * 0.068;
        }
        if (!dragRef.current && targetRotXRef.current !== null) {
          const diffX = targetRotXRef.current - rotationRef.current.x;
          if (Math.abs(diffX) > 0.004) {
            rotationRef.current.x += diffX * step;
            rotMoving = true;
          }
        }
        const pathMoving = arcCount > 1 && pathProgressRef.current < 1;
        if (pathMoving) {
          pathProgressRef.current = motion.matches ? 1 : Math.min(1, pathProgressRef.current + dtSec * 0.85);
        }

        const flightActive = camDist > 0.003 || panDist > 0.001 || zoomMoving || rotMoving || pathMoving;
        const shouldDraw = !minFrameMs || (time - lastDrawTime >= minFrameMs - 1) || flightActive;

        if (shouldDraw) {
          lastDrawTime = time;
          const width = canvas.width;
          const height = canvas.height;
          const aspect = width / Math.max(1, height);
          const povValue = povRef.current ? 1.0 : 0.0;
          gl.viewport(0, 0, width, height);
          gl.clear(gl.COLOR_BUFFER_BIT);

          if (edges.length && modeRef.current !== 2) {
            gl.useProgram(edgeProgram);
            enableAttribs(edgeBuffers);
            gl.uniform3f(edgeUniforms.u_camera_offset, curCam.x, curCam.y, curCam.z);
            gl.uniform2f(edgeUniforms.u_pan, curPan.x, curPan.y);
            gl.uniform1f(edgeUniforms.u_rotation_x, rotationRef.current.x);
            gl.uniform1f(edgeUniforms.u_rotation_y, rotationRef.current.y);
            gl.uniform1f(edgeUniforms.u_zoom, zoomRef.current);
            gl.uniform1f(edgeUniforms.u_aspect, aspect);
            gl.uniform1f(edgeUniforms.u_pov, povValue);
            gl.uniform3f(edgeUniforms.u_line_color, 0.62, 0.72, 0.65);
            gl.uniform1f(edgeUniforms.u_progress, -1.0);
            gl.drawArrays(gl.LINES, 0, edges.length * 2);
          }

          if (arcCount > 1) {
            gl.useProgram(edgeProgram);
            enableAttribs(arcBuffers);
            gl.uniform3f(edgeUniforms.u_camera_offset, curCam.x, curCam.y, curCam.z);
            gl.uniform2f(edgeUniforms.u_pan, curPan.x, curPan.y);
            gl.uniform1f(edgeUniforms.u_rotation_x, rotationRef.current.x);
            gl.uniform1f(edgeUniforms.u_rotation_y, rotationRef.current.y);
            gl.uniform1f(edgeUniforms.u_zoom, zoomRef.current);
            gl.uniform1f(edgeUniforms.u_aspect, aspect);
            gl.uniform1f(edgeUniforms.u_pov, povValue);
            gl.uniform3f(edgeUniforms.u_line_color, 0.96, 0.71, 0.18);
            gl.uniform1f(edgeUniforms.u_progress, pathProgressRef.current);
            gl.drawArrays(gl.LINE_STRIP, 0, arcCount);
          }

          gl.useProgram(program);
          enableAttribs(pointBuffers);
          gl.uniform3f(pointUniforms.u_camera_offset, curCam.x, curCam.y, curCam.z);
          gl.uniform2f(pointUniforms.u_pan, curPan.x, curPan.y);
          gl.uniform1f(pointUniforms.u_rotation_x, rotationRef.current.x);
          gl.uniform1f(pointUniforms.u_rotation_y, rotationRef.current.y);
          gl.uniform1f(pointUniforms.u_zoom, zoomRef.current);
          gl.uniform1f(pointUniforms.u_aspect, aspect);
          gl.uniform1f(pointUniforms.u_pov, povValue);
          gl.uniform1f(pointUniforms.u_focus, focusRef.current);
          gl.uniform1f(pointUniforms.u_has_category, categoryRef.current ? 1.0 : 0.0);
          gl.uniform1f(pointUniforms.u_mode, modeRef.current);
          gl.uniform1f(pointUniforms.u_time, (motion.matches || preset.fps === 0) ? 0 : time * 0.001);
          gl.uniform1f(pointUniforms.u_simple, preset.simple);
          // Sizes are in screen pixels, smaller on a phone, and grow a little as you zoom in.
          const cssWidth = canvas.clientWidth || width;
          gl.uniform1f(pointUniforms.u_scale, (width / cssWidth) * (cssWidth < 620 ? 0.7 : 1) * Math.max(0.8, Math.min(2.2, Math.sqrt(zoomRef.current))) * (preset.simple ? 1 : 2.5));
          gl.drawArrays(gl.POINTS, 0, points.length);
          updateRingRef.current();
        }

        // Eco mode only keeps looping during active 3D flight.
        if (!motion.matches && (preset.fps > 0 || flightActive)) {
          frame = window.requestAnimationFrame(render);
        }
      };

      const refresh = () => {
        previousTime = undefined;
        lastDrawTime = -Infinity;
        if (!frame) frame = window.requestAnimationFrame(render);
      };
      redrawRef.current = refresh;
      document.addEventListener('visibilitychange', refresh);
      motion.addEventListener('change', refresh);
      render();
      return () => {
        categoryBufferRef.current = null;
        redrawRef.current = () => {};
        document.removeEventListener('visibilitychange', refresh);
        motion.removeEventListener('change', refresh);
        if (frame) window.cancelAnimationFrame(frame);
        [...pointBuffers, ...edgeBuffers, ...arcBuffers].forEach(item => gl.deleteBuffer(item.buffer));
        gl.deleteProgram(program);
        gl.deleteProgram(edgeProgram);
      };
    } catch (error) {
      console.warn('3D constellation unavailable:', error);
      const timer = window.setTimeout(() => setWebglReady(false), 0);
      return () => window.clearTimeout(timer);
    }
  }, [clusters, currentSong?.songKey, points, tasteOverlay, transitionArc]);

  const findHovered = event => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    let closest = null;
    let distance = HIT_RADIUS_PX;
    points.forEach(point => {
      if (focusRef.current >= 0 && point.clusterId !== focusRef.current) return;
      if (categoryRef.current && !categorySetRef.current?.has(point.songKey)) return;
      const screen = screenPosition(point, rect.width, rect.height, zoomRef.current, rotationRef.current, camCurrentRef.current, panRef.current, povRef.current);
      if (!screen) return;
      const nextDistance = Math.hypot(screen.x - x, screen.y - y);
      if (nextDistance < distance) {
        closest = point;
        distance = nextDistance;
      }
    });
    if (closest) setTooltipPos({ x, y });
    setHoveredSong(closest);
    return closest;
  };

  const stepZoom = factor => {
    const next = clampZoom(Number((targetZoomRef.current * factor).toFixed(2)));
    targetZoomRef.current = next;
    if (!points.length || !webglReady) {
      zoomRef.current = next;
      syncZoomPct(next);
    }
    redrawRef.current();
  };

  const resetView = () => {
    panTargetRef.current = { x: 0, y: 0 };
    panRef.current = { x: 0, y: 0 };
    camTargetRef.current = povRef.current ? { x: 0, y: 0, z: -0.35 } : { x: 0, y: 0, z: 0 };
    zoomRef.current = 1;
    targetZoomRef.current = 1;
    const facing = currentPoint && !povRef.current ? facingRotation(currentPoint) : null;
    targetRotYRef.current = povRef.current ? 0 : facing?.y ?? null;
    targetRotXRef.current = povRef.current ? 0.08 : facing?.x ?? null;
    syncZoomPct(1);
    setSelectedClusterId(-1);
    setSelectedCategory('');
    setSelectedKey('');
    redrawRef.current();
  };

  const handlePointerDown = event => {
    movedRef.current = false;
    targetRotYRef.current = null;
    targetRotXRef.current = null;
    activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (activePointersRef.current.size === 2) {
      const [p1, p2] = [...activePointersRef.current.values()];
      pinchRef.current = {
        dist: Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
        midX: (p1.x + p2.x) / 2,
        midY: (p1.y + p2.y) / 2,
      };
      dragRef.current = null;
      setIsPanDragging(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
      return;
    }

    const isPan = event.button === 1
      || event.button === 2
      || event.shiftKey
      || spacePressedRef.current
      || dragModeRef.current === 'pan';
    const mode = isPan ? 'pan' : 'orbit';
    dragRef.current = { x: event.clientX, y: event.clientY, fromX: event.clientX, fromY: event.clientY, mode };
    setIsPanDragging(mode === 'pan');
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = event => {
    if (activePointersRef.current.has(event.pointerId)) {
      activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }

    if (activePointersRef.current.size === 2 && pinchRef.current) {
      const [p1, p2] = [...activePointersRef.current.values()];
      const nextDist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2;
      const wrapper = wrapperRef.current;
      if (wrapper) {
        const rect = wrapper.getBoundingClientRect();
        const minDim = Math.max(1, Math.min(rect.width, rect.height));
        const scaleFactor = nextDist / pinchRef.current.dist;
        const oldZoom = zoomRef.current;
        const nextZoom = clampZoom(oldZoom * scaleFactor);
        const worldPerPx = 1 / (minDim * MAP_SCALE * nextZoom);
        const dx = midX - pinchRef.current.midX;
        const dy = midY - pinchRef.current.midY;
        const cx = (midX - rect.left) - rect.width / 2;
        const cy = -((midY - rect.top) - rect.height / 2);
        const invDelta = (1 / nextZoom) - (1 / oldZoom);
        const nextPan = {
          x: clampPan(panRef.current.x + dx * worldPerPx + (cx / (minDim * MAP_SCALE)) * invDelta),
          y: clampPan(panRef.current.y - dy * worldPerPx + (cy / (minDim * MAP_SCALE)) * invDelta),
        };
        panRef.current = nextPan;
        panTargetRef.current = nextPan;
        zoomRef.current = nextZoom;
        targetZoomRef.current = nextZoom;
        syncZoomPct(nextZoom);
      }
      pinchRef.current = { dist: nextDist, midX, midY };
      movedRef.current = true;
      redrawRef.current();
      return;
    }

    if (dragRef.current) {
      const dx = event.clientX - dragRef.current.x;
      const dy = event.clientY - dragRef.current.y;
      // Measured from where it began, so a slow drag is not taken for a tap; a finger is never quite still.
      if (Math.hypot(event.clientX - dragRef.current.fromX, event.clientY - dragRef.current.fromY) > (event.pointerType === 'touch' ? 8 : 3)) movedRef.current = true;

      if (dragRef.current.mode === 'pan') {
        const rect = wrapperRef.current?.getBoundingClientRect();
        const minDim = Math.max(1, Math.min(rect?.width || 800, rect?.height || 600));
        const worldPerPx = 1 / (minDim * MAP_SCALE * zoomRef.current);
        const nextPan = {
          x: clampPan(panRef.current.x + dx * worldPerPx),
          y: clampPan(panRef.current.y - dy * worldPerPx),
        };
        panRef.current = nextPan;
        panTargetRef.current = nextPan;
      } else {
        rotationRef.current.y += dx * 0.008;
        rotationRef.current.x = Math.max(-1.2, Math.min(1.2, rotationRef.current.x + dy * 0.008));
      }
      dragRef.current = { ...dragRef.current, x: event.clientX, y: event.clientY };
      redrawRef.current();
    } else {
      findHovered(event);
    }
  };

  // Also for a touch the system takes away. The finger left after a pinch goes on turning the map.
  const releasePointer = event => {
    activePointersRef.current.delete(event.pointerId);
    if (activePointersRef.current.size < 2) pinchRef.current = null;
    const [rest] = activePointersRef.current.values();
    dragRef.current = rest ? { ...rest, fromX: rest.x, fromY: rest.y, mode: dragModeRef.current } : null;
    setIsPanDragging(false);
  };
  const handleClick = event => {
    if (movedRef.current) return;
    const target = findHovered(event);
    // A finger has no hover, so the first tap shows the song and the second plays it.
    if (isCompact || (event.nativeEvent.pointerType && event.nativeEvent.pointerType !== 'mouse')) {
      setHoveredSong(null);
      // A second tap near the chosen star plays it, even where stars crowd together.
      const box = event.currentTarget.getBoundingClientRect();
      const chosen = selectedPoint && screenPosition(selectedPoint, box.width, box.height, zoomRef.current, rotationRef.current, camCurrentRef.current, panRef.current, povRef.current);
      const again = chosen && Math.hypot(event.clientX - box.left - chosen.x, event.clientY - box.top - chosen.y) < 32;
      if (again && selectedPoint !== currentPoint) playSong(selectedPoint);
      else if (target && target.songKey === selectedKey) playSong(target);
      else setSelectedKey(target?.songKey || '');
      return;
    }
    if (!target) return;
    if (event.shiftKey) onAddToQueue?.(target);
    else playSong(target);
  };

  const hoveredCluster = hoveredSong && clusterById.get(hoveredSong.clusterId);
  const hoveredMetric = hoveredSong && tasteOverlay.metricsByKey.get(hoveredSong.songKey);
  const hoveredStatus = hoveredMetric ? STATUS_META[hoveredMetric.status] : null;
  const selectedCluster = selectedClusterId >= 0 ? clusterById.get(selectedClusterId) : null;
  const playableClusterSongs = useMemo(
    () => (selectedCluster ? selectedCluster.songs.filter(song => song.driveFileId) : []),
    [selectedCluster],
  );
  const playableCategorySongs = useMemo(
    () => (selectedCategoryObj ? selectedCategoryObj.songs.filter(song => song.driveFileId) : []),
    [selectedCategoryObj],
  );

  if (!galaxy) {
    return <div className="view-loading" role="status">Placing your songs…</div>;
  }

  const countLabel = count => `${count.toLocaleString()} ${count === 1 ? 'song' : 'songs'}`;
  const spaceName = galaxy.mode === 'audio' ? galaxy.audio.model : 'tags';
  const subtitle = `${points.length.toLocaleString()} of ${countLabel(totalReadyCount)}, placed by ${galaxy.mode === 'audio' ? 'how they sound' : 'artist, title and mood'}`;
  const anchorTitle = tasteOverlay.anchorTrack ? displayTrackTitle(tasteOverlay.anchorTrack) : '';
  const filterName = selectedCluster ? selectedCluster.label || 'Mixed' : selectedCategory;
  const closeSheet = () => setPhoneSheet('');

  const highlightControl = (
    <div className="segmented" role="group" aria-label="Which songs stand out">
      {[['focus', 'Your taste', 'Bright: close to the chosen song and to what you play'], ['shift', 'This week', 'Bright: songs you play more this week than usual'], ['all', 'All', 'Every song equally bright']].map(([key, label, title]) => (
        <button key={key} type="button" title={title} aria-pressed={highlightMode === key} onClick={() => setHighlightMode(key)}>{label}</button>
      ))}
    </div>
  );
  const viewControl = (
    <div className="segmented" role="group" aria-label="Where you look from">
      <button type="button" aria-pressed={!povMode} onClick={() => setPovMode(false)}>Outside</button>
      <button type="button" aria-pressed={povMode} onClick={() => setPovMode(true)}>Inside</button>
    </div>
  );
  const dragControl = (
    <div className="segmented segmented--icons" role="group" aria-label="What dragging does">
      <button type="button" aria-label="Drag to turn" title="Drag to turn" aria-pressed={dragMode === 'orbit' && !spacePanActive} onClick={() => setDragMode('orbit')}><Rotate3d size={16} />{isCompact && 'Turn it'}</button>
      <button type="button" aria-label="Drag to move" title="Drag to move (or hold Space, Shift or the right button)" aria-pressed={dragMode === 'pan' || spacePanActive} onClick={() => setDragMode('pan')}><Hand size={16} />{isCompact && 'Move it'}</button>
    </div>
  );
  const zoomControl = (
    <div className="galaxy-zoom" role="group" aria-label="Zoom">
      <button type="button" onClick={() => stepZoom(0.8)} aria-label="Zoom out" title="Zoom out"><Minus size={16} /></button>
      <button type="button" className="galaxy-zoom__value" onClick={resetView} aria-label={`Reset zoom (${zoomPct}%)`} title="Reset the view">{zoomPct}%</button>
      <button type="button" onClick={() => stepZoom(1.25)} aria-label="Zoom in" title="Zoom in"><Plus size={16} /></button>
    </div>
  );

  const optionsBody = (
    <div className="galaxy-settings">
      {isCompact && <div><h3>Which songs stand out</h3>{highlightControl}</div>}
      {isCompact && <div><h3>Look from</h3>{viewControl}</div>}
      {isCompact && <div><h3>One finger drags to</h3>{dragControl}</div>}
      {isCompact && <div><h3>Zoom</h3>{zoomControl}</div>}
      <div>
        <h3>Place songs by</h3>
        <div className="segmented" role="group" aria-label="Place songs by">
          <button type="button" aria-pressed={spacePreference !== 'metadata' && galaxy.mode === 'audio'} disabled={!galaxy.audio} title={galaxy.audio ? `Uses ${galaxy.audio.model}` : 'No sound data for these songs yet'} onClick={() => setSpacePreference('auto')}>Sound</button>
          <button type="button" aria-pressed={spacePreference === 'metadata' || galaxy.mode === 'metadata'} title="Uses title, artist, genre and mood" onClick={() => setSpacePreference('metadata')}>Tags</button>
        </div>
      </div>
      {hasUnreadyLoaded && (
        <div>
          <h3>Songs on the map</h3>
          <div className="segmented" role="group" aria-label="Songs on the map">
            <button type="button" aria-pressed={filterMode === 'all'} onClick={() => setFilterMode('all')}>All {songs.length.toLocaleString()}</button>
            <button type="button" aria-pressed={filterMode === 'ready'} onClick={() => setFilterMode('ready')}>Playable {totalReadyCount.toLocaleString()}</button>
          </div>
        </div>
      )}
      <div>
        <h3>Movement</h3>
        <div className="segmented" role="group" aria-label="Movement">
          {Object.entries(PERF_PRESETS).map(([key, preset]) => (
            <button key={key} type="button" aria-pressed={perfMode === key} title={key === 'eco' ? 'Draws only when you touch the map' : 'Turns slowly by itself'} onClick={() => setPerfMode(key)}>{preset.label}</button>
          ))}
        </div>
      </div>
      <label className="galaxy-settings__check">
        <input type="checkbox" checked={followPlaying} onChange={event => setFollowPlaying(event.target.checked)} /> Follow the playing song
      </label>
    </div>
  );

  const regionList = (
    <ul className="galaxy-regions" aria-label="Regions">
      {clusters.map(({ clusterId, songs: clusterSongs, label: name, facts }) => {
        const label = name || 'Mixed';
        const evidence = (facts || []).map(fact => `${fact.label} ${Math.round(fact.share * 100)}%`).join(', ');
        const stats = tasteOverlay.clusterSummary?.get(clusterId);
        const fit = tasteOverlay.hasSignal && stats?.count ? Math.round((stats.sumFocus / stats.count) * 100) : null;
        const playable = clusterSongs.filter(song => song.driveFileId);
        const isSelected = selectedClusterId === clusterId;
        return (
          <li key={clusterId} className={isSelected ? 'is-selected' : ''} style={{ '--ink': clusterColor(clusterId) }}>
            <button
              type="button"
              className="galaxy-regions__pick"
              aria-pressed={isSelected}
              onClick={() => { setSelectedCategory(''); setSelectedClusterId(isSelected ? -1 : clusterId); closeSheet(); }}
              onMouseEnter={() => setHoveredClusterId(clusterId)}
              onMouseLeave={() => setHoveredClusterId(-1)}
              onFocus={() => setHoveredClusterId(clusterId)}
              onBlur={() => setHoveredClusterId(-1)}
            >
              <i /><span><strong>{label}</strong><small title={fit === null ? undefined : 'Average of how well its songs fit your taste'}>{countLabel(clusterSongs.length)}{fit === null ? '' : `, ${fit}% your taste`}</small>{evidence && <small className="galaxy-regions__why" title={`Songs here that are: ${evidence}`}>{evidence}</small>}</span>
            </button>
            {onPlayCluster && playable.length > 0 && <button type="button" className="icon-btn" aria-label={`Play ${label}`} title={`Play ${label}`} onClick={() => { onPlayCluster(playable); closeSheet(); }}><Play size={16} fill="currentColor" /></button>}
          </li>
        );
      })}
    </ul>
  );
  const tagList = categories.length > 0 && (
    <div className="galaxy-tags" role="group" aria-label="Tags">
      {categories.map(({ label, songs: tagSongs }) => (
        <button
          key={label}
          type="button"
          className={`explore-chip${selectedCategory === label ? ' is-active' : ''}`}
          aria-pressed={selectedCategory === label}
          onClick={() => { setSelectedClusterId(-1); setSelectedCategory(selectedCategory === label ? '' : label); closeSheet(); }}
        >
          {label} <small>{tagSongs.length.toLocaleString()}</small>
        </button>
      ))}
    </div>
  );
  const mapNotes = (
    <>
      {isCapped && <p className="galaxy-note">Showing {filteredSongs.length.toLocaleString()} of {eligibleSongs.length.toLocaleString()} songs. The map holds {MAX_CLUSTER_SONGS.toLocaleString()} at most.</p>}
      {galaxy.excluded > 0 && <p className="galaxy-note">{countLabel(galaxy.excluded)} not analysed yet. <button type="button" onClick={() => setSpacePreference('metadata')}>Place by tags to see them</button></p>}
      {spacePreference === 'metadata' && galaxy.audio && <p className="galaxy-note">Placed by tags. <button type="button" onClick={() => setSpacePreference('auto')}>Go back to sound</button></p>}
    </>
  );

  // While a region or tag is chosen, everything else fades; this says so and undoes it.
  const filterPlayable = selectedCluster ? playableClusterSongs : playableCategorySongs;
  const filterBar = filterName && (
    <div className="galaxy-filter">
      {selectedCluster && <i style={{ background: clusterColor(selectedCluster.clusterId) }} />}
      <span>{filterName}</span>
      {onPlayCluster && filterPlayable.length > 0 && <button type="button" aria-label={`Play ${filterName}`} title="Play these songs" onClick={() => onPlayCluster(filterPlayable)}><Play size={15} fill="currentColor" /></button>}
      <button type="button" aria-label="Show the whole galaxy" title="Show the whole galaxy" onClick={() => { setSelectedClusterId(-1); setSelectedCategory(''); }}><X size={16} /></button>
    </div>
  );

  const path = trackProfile?.transition;
  const rank = (value, isPercentile) => (isPercentile ? formatPercentile(value) : `${value}%`);
  const songDetails = shownPoint && trackProfile && (
    <section className="galaxy-song" aria-label={selectedPoint ? 'Chosen song' : 'Playing song'}>
      <div className="galaxy-song__head">
        <AsyncArtworkImage song={shownPoint} size={160} sizes="64px" alt="" className="galaxy-song__art" />
        <div>
          <small>{shownPoint === currentPoint ? (isPlaying ? 'Playing' : 'Paused') : 'Chosen'}</small>
          <strong>{displayTrackTitle(shownPoint.track)}</strong>
          {shownPoint.artist && <a {...songLinkProps('artist', shownPoint, onGoToArtist)}>{shownPoint.artist}</a>}
        </div>
        {selectedPoint && !isCompact && <button type="button" className="icon-btn" aria-label="Clear chosen song" onClick={() => setSelectedKey('')}><X size={18} /></button>}
      </div>
      {shownPoint !== currentPoint && (
        <div className="button-row">
          <button type="button" className="btn-primary" onClick={() => { playSong(shownPoint); closeSheet(); }}><Play size={16} fill="currentColor" /> Play</button>
          {onAddToQueue && <button type="button" className="panel-action-btn" onClick={() => onAddToQueue(shownPoint)}><ListPlus size={16} /> Add to queue</button>}
        </div>
      )}
      <dl className="facts">
        <div><dt>Region</dt><dd><i style={{ background: clusterColor(shownPoint.clusterId) }} />{trackProfile.clusterLabel}</dd></div>
        {trackProfile.genre && trackProfile.genre !== 'Open format' && <div><dt>Genre</dt><dd><a {...songLinkProps('genre', { ...shownPoint, genre: trackProfile.genre }, onGoToGenre)}>{trackProfile.genre}</a></dd></div>}
        {trackProfile.feel && <div><dt>Feel</dt><dd>{trackProfile.feel}</dd></div>}
        {trackProfile.bpm && <div><dt>Tempo</dt><dd>{trackProfile.bpm} BPM</dd></div>}
        {trackProfile.musicalKey && <div><dt>Key</dt><dd>{trackProfile.musicalKey}</dd></div>}
        {trackProfile.energyPct !== null && <div><dt>Energy</dt><dd>{trackProfile.energyPct}%</dd></div>}
      </dl>
      {path && (
        <div className="galaxy-path">
          <h3>Coming from {displayTrackTitle(path.fromTrack)}</h3>
          <dl className="facts">
            <div><dt>Move</dt><dd>{path.sameCluster ? 'Stays in the region' : 'Crosses to another region'}</dd></div>
            {path.soundMatchPct !== null && (
              <div title={path.soundMatchIsPercentile ? `Rank among ${path.soundPoolSize.toLocaleString()} songs (${path.soundSpaceLabel})` : `Direct similarity (${path.soundSpaceLabel})`}>
                <dt>{path.soundSpaceLabel === 'metadata tags' ? 'Shared tags' : 'Similar sound'}</dt><dd>{rank(path.soundMatchPct, path.soundMatchIsPercentile)}</dd>
              </div>
            )}
            {path.seamMatchPct !== null && (
              <div title={path.seamMatchIsPercentile ? `How its opening matches the last ending, ranked among ${path.seamPoolSize.toLocaleString()} songs (${path.seamModel})` : `How its opening matches the last ending (${path.seamModel})`}>
                <dt>Ending into opening</dt><dd>{rank(path.seamMatchPct, path.seamMatchIsPercentile)}</dd>
              </div>
            )}
            {path.bpmDelta !== null && <div><dt>Tempo change</dt><dd>{path.bpmDelta > 0 ? '+' : ''}{path.bpmDelta} BPM</dd></div>}
          </dl>
        </div>
      )}
    </section>
  );

  const nextTitle = highlightMode === 'shift' ? 'Rising this week' : anchorTitle ? `Closest to ${anchorTitle}` : 'Try next';
  const nextSongs = topGlowingSongs.length > 0 && (
    <section className="galaxy-next" aria-label="Where to go next">
      <h3>{nextTitle}</h3>
      <ol>
        {topGlowingSongs.map(song => {
          const metric = tasteOverlay.metricsByKey.get(song.songKey);
          const value = formatNextPathValue({ metric, highlightMode, hasSignal: tasteOverlay.hasSignal });
          const valueTitle = highlightMode === 'shift'
            ? 'Compared with how much you usually play it'
            : Number.isFinite(metric?.similarity) && anchorTitle
              ? `How close it is to ${anchorTitle}, from 0 to 100 (${spaceName})`
              : Number.isFinite(metric?.focusPct) ? 'How well it fits your taste, ranked against every song on the map' : undefined;
          return (
            <li key={song.songKey}>
              <button type="button" className="track-row" onClick={() => { playSong(song); closeSheet(); }}>
                <span className="track-row__art"><AsyncArtworkImage song={song} size={96} sizes="48px" alt="" /><Play fill="currentColor" /></span>
                <span className="track-row__name"><strong>{displayTrackTitle(song.track)}</strong><small>{song.artist}</small></span>
                {value !== null && <span className="galaxy-next__value" title={valueTitle}>{value}</span>}
              </button>
            </li>
          );
        })}
      </ol>
      {onAddAllToQueue && <button type="button" className="panel-action-btn" onClick={() => { onAddAllToQueue?.(topGlowingSongs); setPhoneSheet(''); }}><ListPlus size={16} /> Queue {topGlowingSongs.length === 1 ? 'it' : `these ${topGlowingSongs.length}`}</button>}
    </section>
  );

  return (
    <div className={`galaxy${filterName ? ' has-filter' : ''}`}>
      <div
        className={`galaxy-map ${isPanDragging ? 'is-pan-dragging' : (dragMode === 'pan' || spacePanActive ? 'is-pan-cursor' : '')}`}
        ref={wrapperRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={releasePointer}
        onPointerCancel={event => { releasePointer(event); movedRef.current = true; }}
        onLostPointerCapture={event => { if (event.target === event.currentTarget) releasePointer(event); }}
        // Not the end of a drag: when the map takes a touch over from the canvas, WebKit reports the finger as having left.
        onPointerLeave={() => setHoveredSong(null)}
        onContextMenu={event => event.preventDefault()}
        onClick={handleClick}
      >
        <canvas
          ref={canvasRef}
          className="galaxy-map__canvas"
          tabIndex={0}
          role="application"
          aria-label="Music galaxy. Arrow keys select the nearest song in that direction. Enter plays. Shift Enter adds to queue."
          aria-describedby="galaxy-focus-announcement"
          onKeyDown={handleMapKeyDown}
          onFocus={event => { if (!event.currentTarget.matches(':focus-visible')) return; keyboardActiveRef.current = true; setKeyboardActive(true); updateRingRef.current(); }}
          onBlur={() => { keyboardActiveRef.current = false; setKeyboardActive(false); }}
        />
        <div className="galaxy-labels" ref={labelsRef} aria-hidden="true">
          {regionLabels.map(region => <span key={region.clusterId}><i style={{ background: clusterColor(region.clusterId) }} />{region.label}</span>)}
        </div>
        {currentPoint && <span ref={playingRef} className={`galaxy-mark galaxy-mark--playing${isPlaying ? ' is-playing' : ''}`} aria-hidden="true"><b>{displayTrackTitle(currentPoint.track)}</b></span>}
        {selectedPoint && selectedPoint !== currentPoint && <span ref={pickedRef} className="galaxy-mark galaxy-mark--picked" aria-hidden="true"><b>{displayTrackTitle(selectedPoint.track)}</b></span>}
        {keyboardActive && focusedPoint && <span ref={ringRef} className="galaxy-mark galaxy-mark--focus" aria-hidden="true" />}
        <span id="galaxy-focus-announcement" className="navigation-sr-only" aria-live="polite" aria-atomic="true">
          {keyboardActive && focusedPoint ? `${displayTrackTitle(focusedPoint.track)} by ${focusedPoint.artist}` : ''}
        </span>

        <div className="galaxy-top" onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
          <div className="galaxy-title"><h1>Galaxy</h1>{!isCompact && !filterBar && <p title={galaxy.mode === 'audio' ? `Sound data: ${galaxy.audio.model}` : undefined}>{countLabel(points.length)}</p>}</div>
          {isCompact ? (
            <>
              {filterBar || <button type="button" className="galaxy-btn" aria-haspopup="dialog" onClick={() => setPhoneSheet('regions')}><Layers size={17} /> Regions</button>}
              <button type="button" className="galaxy-btn galaxy-btn--round" aria-label="Back to the middle" onClick={resetView}><LocateFixed size={19} /></button>
              <button type="button" className="galaxy-btn galaxy-btn--round" aria-label="Galaxy options" aria-haspopup="dialog" onClick={() => setPhoneSheet('options')}><SlidersHorizontal size={19} /></button>
            </>
          ) : (
            <>
              {filterBar}
              {highlightControl}
              <details ref={popoverRef} className="galaxy-options" open={effectivePopoverOpen} onToggle={event => setPopoverOpen(event.currentTarget.open)}>
                <summary className="galaxy-btn galaxy-btn--round" aria-label="Galaxy options" title="Galaxy options"><SlidersHorizontal size={18} /></summary>
                <div className="galaxy-options__panel">{optionsBody}</div>
              </details>
            </>
          )}
        </div>
        {!isCompact && (
          <div className="galaxy-bottom" onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
            {viewControl}
            {dragControl}
            {zoomControl}
            <button type="button" className="galaxy-btn galaxy-btn--round" onClick={resetView} aria-label="Back to the middle" title="Back to the middle"><LocateFixed size={18} /></button>
          </div>
        )}

        {points.length === 0 && (
          <p className="galaxy-message" role="status">{songs.length ? 'No songs match this filter.' : 'Import or sync songs to see them here.'}</p>
        )}
        {!webglReady && <p className="galaxy-message">This browser cannot draw the 3D map. Your songs are all still in Library and Search.</p>}
        {hoveredSong && !isCompact && (
          <div className="galaxy-tooltip" style={{ '--x': `${tooltipPos.x}px`, '--y': `${tooltipPos.y}px` }}>
            <strong>{displayTrackTitle(hoveredSong.track) || 'Unknown song'}</strong>
            <span>{hoveredSong.artist || 'Unknown artist'}</span>
            {hoveredCluster && <span><i style={{ background: clusterColor(hoveredCluster.clusterId) }} />{hoveredCluster.label || 'Mixed'}</span>}
            {hoveredStatus && (
              <span>
                {hoveredStatus.label}
                {tasteOverlay.hasSignal && hoveredMetric.focusPct != null ? `, ${formatPercentile(hoveredMetric.focusPct)} for your taste` : ''}
                {hoveredMetric.similarity != null && hoveredSong.songKey !== tasteOverlay.anchorSongKey ? `, ${formatSimilarity(hoveredMetric.similarity)} similar` : ''}
                {hoveredMetric.canonicalPlays > 0
                  ? `, ${hoveredMetric.canonicalPlays} ${hoveredMetric.canonicalPlays === 1 ? 'play' : 'plays'}`
                  : (hoveredMetric.plays > 0 ? `, started ${hoveredMetric.plays} times` : '')}
              </span>
            )}
            <small>{onAddToQueue ? 'Click to play, Shift-click to queue' : 'Click to play'}</small>
          </div>
        )}
      </div>

      {isCompact ? (
        <>
          <div className="galaxy-card">
            {shownPoint ? (
              <button type="button" className="galaxy-card__song" aria-haspopup="dialog" onClick={() => setPhoneSheet('song')}>
                <span className="galaxy-card__covers">
                  {(selectedPoint ? [selectedPoint] : topGlowingSongs.slice(0, 3)).map(song => <AsyncArtworkImage key={song.songKey} song={song} size={96} sizes="48px" alt="" className="galaxy-card__art" />)}
                </span>
                <span className="track-row__name">
                  <strong>{selectedPoint ? displayTrackTitle(shownPoint.track) : nextTitle}</strong>
                  <small>{selectedPoint ? shownPoint.artist : `${countLabel(topGlowingSongs.length)} to try next`}</small>
                </span>
                {!selectedPoint && <ChevronUp size={20} />}
              </button>
            ) : <p>Tap a star to see the song. Tap it again to play.</p>}
            {selectedPoint && (
              <>
                {onAddToQueue && <button type="button" className="icon-btn" aria-label="Add to queue" onClick={() => onAddToQueue(selectedPoint)}><ListPlus size={20} /></button>}
                {selectedPoint !== currentPoint && <button type="button" className="galaxy-card__play" aria-label={`Play ${displayTrackTitle(selectedPoint.track)}`} onClick={() => playSong(selectedPoint)}><Play size={20} fill="currentColor" /></button>}
                <button type="button" className="icon-btn" aria-label="Clear chosen song" onClick={() => setSelectedKey('')}><X size={20} /></button>
              </>
            )}
          </div>
          <PhoneSheet open={phoneSheet === 'regions'} title="Regions" onClose={closeSheet}>
            {regionList}
            {tagList && <h3 className="galaxy-sheet-title">Tags</h3>}
            {tagList}
            <p className="galaxy-note">{subtitle}.</p>
            {mapNotes}
          </PhoneSheet>
          <PhoneSheet open={phoneSheet === 'options'} title="Galaxy options" onClose={closeSheet}>{optionsBody}</PhoneSheet>
          <PhoneSheet open={phoneSheet === 'song'} title={selectedPoint ? 'Song' : 'From here'} onClose={closeSheet}>{songDetails}{nextSongs}</PhoneSheet>
        </>
      ) : (
        <aside className="galaxy-side" aria-label="Galaxy details">
          {songDetails}
          {nextSongs}
          <section>
            <h3>Regions</h3>
            {regionList}
            {mapNotes}
          </section>
          {tagList && <section><h3>Tags</h3>{tagList}</section>}
        </aside>
      )}
    </div>
  );
}
