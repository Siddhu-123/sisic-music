// Draws the record from the song's groove picture (services/groovePictures.js). Every pixel works out which turn
// it is on and where along the song that is, then lights the groove by how rough it is there.
import { CUT_RATE, DISC, PLACES, TURN_SAMPLES } from './disc.js';

// Shares of the space between two turns: half the groove's width at rest, and the most a wall may move.
const GROOVE = { half: 0.2, travel: 0.27 };

const VERTEX = `#version 300 es
in vec2 at; void main() { gl_Position = vec4(at, 0., 1.); }`;

const FRAGMENT = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
uniform sampler2D uRough;
uniform vec2 uSize, uOrigin;   // canvas px; the point of the record at its centre
uniform float uScale;          // record radii per px
uniform float uAngle;          // platter angle, turns (0–1)
uniform float uMotion;         // turns covered during one frame
uniform float uTurns, uPitch, uRows;
out vec4 colour;
const float TAU = 6.283185307;
const vec3 LAMP = vec3(-.95, -1.25, 1.15), EYE = vec3(0., .25, 3.4);

void main() {
  vec2 p = uOrigin + (vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y) - uSize * .5) * uScale;
  float r = length(p);
  float rim = clamp((1. - r) / uScale, 0., 1.);
  if (rim <= 0. || r < ${(DISC.label - 0.01).toFixed(3)}) { colour = vec4(0.); return; }

  vec2 out2 = p / r;                         // away from the spindle
  vec2 along = vec2(out2.y, -out2.x);        // the way the song runs along the groove
  vec3 light = normalize(LAMP - vec3(p, 0.)), eye = normalize(EYE - vec3(p, 0.));
  vec3 halfway = normalize(light + eye);

  float within = fract(uAngle - atan(p.y, p.x) / TAU);
  float x = (${DISC.outer.toFixed(3)} - r) / uPitch;       // turns in from the outer edge
  bool music = x > 0. && x < uTurns;
  float pitch = uPitch, turn = floor(x - within + .5);
  if (!music) {                              // lead-in and run-out: the same spiral, spaced wide, silent
    float edge = x <= 0. ? ${DISC.outer.toFixed(3)} : ${DISC.outer.toFixed(3)} - uTurns * uPitch;
    pitch = .016; x = (edge - r) / pitch; turn = floor(x - within + .5);
  }
  float place = turn + within;               // turns since the first note
  float side = place - x;                    // distance from the groove's centre line, in pitches, outward
  float spacing = pitch / uScale;            // px between turns

  // Roughness averaged over the arc this pixel sees during the frame.
  float env = 0.;
  if (music) {
    for (int i = 0; i < 4; i++) {
      float at = place - uMotion * (float(i) + .5) / 4.;
      env += texture(uRough, vec2((1. + fract(at) * ${PLACES}.) / ${PLACES + 2}., (floor(at) + .5 - side) / uRows)).r;
    }
    env *= .25;
  }
  float arc = TAU * r / ${TURN_SAMPLES}.;        // groove length per sample at ${CUT_RATE} Hz, the unit roughness is in
  float toSlope = ${GROOVE.travel.toFixed(3)} * uPitch / arc;

  // From a distance: a groove returns light only where it runs square to the lamp, which is the bright
  // wedge on every real record. Music tilts the walls, so loud turns spread that wedge and dim it.
  float tilt = dot(halfway.xy, along);
  float rough = env * .5 * toSlope;
  float base = .052, spread = sqrt(base * base + rough * rough * .55);
  float gloss = (base / spread) * exp(-tilt * tilt / (2. * spread * spread));
  float haze = exp(-tilt * tilt / .05);
  float far = .036 + .74 * gloss + haze * (.05 + .8 * rough * base / spread);
  if (!music) far = .034 + .42 * exp(-tilt * tilt / .004) + .04 * haze;

  // Up close: the V itself, its edges softened by the music passing too fast to follow.
  float near = far, close = smoothstep(2.2, 5.5, spacing);
  if (close > 0.) {
    float soft = .75 / spacing + .2 * env, half1 = ${GROOVE.half.toFixed(3)};
    float inside = smoothstep(-half1 - soft, -half1 + soft, side) * (1. - smoothstep(half1 - soft, half1 + soft, side));
    float outer = smoothstep(-.75 / spacing, .75 / spacing, side);
    vec3 inwall = normalize(vec3(out2, 1.)), outwall = normalize(vec3(-out2, 1.));
    vec3 lamp = normalize(vec3(-.62, -.78, .62));
    vec2 lit = max(vec2(dot(inwall, lamp), dot(outwall, lamp)), 0.);
    vec2 shine = pow(max(vec2(dot(inwall, normalize(lamp + eye)), dot(outwall, normalize(lamp + eye))), 0.), vec2(22.));
    float depth = clamp((half1 - abs(side)) / half1, 0., 1.);
    float walls = mix(.028 + .34 * lit.x * lit.x + .5 * shine.x, .028 + .34 * lit.y * lit.y + .5 * shine.y, outer) * mix(1., .5, depth);
    near = mix(.105, walls, inside);
  }
  float value = mix(far, near, close);
  value = mix(value, .16, smoothstep(.985, .997, r) * (1. - smoothstep(.997, 1., r)) * .7);
  colour = vec4(value * vec3(1., .985, .955), 1.) * rim;
}`;

export function createRenderer(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' });
  if (!gl) throw new Error('This browser has no WebGL 2.');
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source); gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.bindAttribLocation(program, 0, 'at'); gl.vertexAttribPointer(gl.getAttribLocation(program, 'at'), 2, gl.FLOAT, false, 0, 0);
  const at = Object.fromEntries(['uRough', 'uSize', 'uOrigin', 'uScale', 'uAngle', 'uMotion', 'uTurns', 'uPitch', 'uRows']
    .map(name => [name, gl.getUniformLocation(program, name)]));
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.uniform1i(at.uRough, 0);
  let loaded = false;

  /** `picture`: roughness 0–15, PLACES to a turn. */
  const load = (picture, turns) => {
    // One turn a row, with the neighbouring places at both ends so the seam does not show.
    const rows = Math.ceil(picture.length / PLACES), width = PLACES + 2, pixels = new Uint8Array(width * rows);
    for (let row = 0; row < rows; row += 1) {
      for (let i = 0; i < width; i += 1) pixels[(row * width) + i] = 255 * (((picture[(row * PLACES) + i - 1] || 0) / 15) ** (1 / 0.6));
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, rows, 0, gl.RED, gl.UNSIGNED_BYTE, pixels);
    for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, name, gl.LINEAR);
    for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, name, gl.CLAMP_TO_EDGE);
    gl.uniform1f(at.uRows, rows);
    setTurns(turns);
    loaded = true;
  };
  const setTurns = turns => { gl.uniform1f(at.uTurns, turns); gl.uniform1f(at.uPitch, (DISC.outer - DISC.inner) / turns); };
  // Draws into the lower left `width` × `height` px of the canvas.
  const draw = ({ width, height, origin = [0, 0], scale, angle, motion = 0 }) => {
    if (!loaded) return;
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(at.uSize, width, height); gl.uniform2f(at.uOrigin, origin[0], origin[1]);
    gl.uniform1f(at.uScale, scale); gl.uniform1f(at.uAngle, angle - Math.floor(angle)); gl.uniform1f(at.uMotion, Math.abs(motion));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  return { load, setTurns, draw, clear: () => { loaded = false; gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }, dispose: () => { gl.getExtension('WEBGL_lose_context')?.loseContext(); } };
}
