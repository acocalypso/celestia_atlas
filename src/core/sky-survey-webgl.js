import { projectEquatorial } from "./projection.js";
import {
  hipsTilePointToEquatorial,
  skySurveyAllskyTileKey,
  skySurveyTileKey,
} from "./sky-survey.js";

const VERTEX_SHADER = `
attribute vec2 a_position;
attribute vec2 a_texture;
attribute float a_visibility;
varying vec2 v_texture;
varying float v_visibility;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
  v_texture = a_texture;
  v_visibility = a_visibility;
}`;

const FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D u_image;
varying vec2 v_texture;
varying float v_visibility;
void main() {
  if (v_visibility < 0.0) discard;
  gl_FragColor = texture2D(u_image, v_texture);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Sky survey WebGL shader failed: ${message}`);
  }
  return shader;
}

function createProgram(gl) {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`Sky survey WebGL program failed: ${message}`);
  }
  return program;
}

function deinterleaveTileIndex(tileIndex, order) {
  const faceSize = 4 ** order;
  let nested = tileIndex % faceSize;
  let x = 0;
  let y = 0;
  let place = 1;
  for (let bit = 0; bit < order; bit += 1) {
    x += (nested % 2) * place;
    nested = Math.floor(nested / 2);
    y += (nested % 2) * place;
    nested = Math.floor(nested / 2);
    place *= 2;
  }
  return { x, y };
}

function resolveTextureTile(tiles, targetOrder, tileIndex, minimumOrder) {
  for (let order = targetOrder; order >= minimumOrder; order -= 1) {
    const divisor = 4 ** (targetOrder - order);
    const ancestorIndex = Math.floor(tileIndex / divisor);
    const regularKey = skySurveyTileKey(order, ancestorIndex);
    if (tiles.has(regularKey))
      return {
        order,
        tileIndex: ancestorIndex,
        key: regularKey,
        tile: tiles.get(regularKey),
      };
    const allskyKey = skySurveyAllskyTileKey(order, ancestorIndex);
    if (tiles.has(allskyKey))
      return {
        order,
        tileIndex: ancestorIndex,
        key: allskyKey,
        tile: tiles.get(allskyKey),
      };
  }
  return null;
}

function contiguousPixels(tile) {
  const dataWidth = tile.dataWidth ?? tile.width;
  const offsetX = tile.offsetX ?? 0;
  const offsetY = tile.offsetY ?? 0;
  if (
    dataWidth === tile.width &&
    offsetX === 0 &&
    offsetY === 0 &&
    tile.data.length === tile.width * tile.height * 4
  )
    return tile.data;
  const pixels = new Uint8Array(tile.width * tile.height * 4);
  for (let row = 0; row < tile.height; row += 1) {
    const sourceStart = ((offsetY + row) * dataWidth + offsetX) * 4;
    const targetStart = row * tile.width * 4;
    pixels.set(
      tile.data.subarray(sourceStart, sourceStart + tile.width * 4),
      targetStart,
    );
  }
  return pixels;
}

/**
 * Direct HiPS tile compositor modelled on the progressive rendering strategy
 * used by native planetarium engines: every tile is a GPU texture on a curved
 * mesh and an already-loaded ancestor covers it until full detail arrives.
 */
export function createSkySurveyWebglRenderer(canvas, onRestore = () => {}) {
  const gl = canvas.getContext("webgl", {
    alpha: true,
    antialias: true,
    depth: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
    powerPreference: "high-performance",
  });
  if (!gl) return null;

  let program;
  let buffer;
  let indexBuffer;
  // Only tile coordinates are invariant. Projection, horizon visibility and
  // ancestor texture offsets must still follow the current frame.
  const meshes = new Map();
  let meshSurvey;
  let meshFrame;
  let meshOrder;
  let meshSubdivisions;
  const maxGridWidth = 17;
  const vertices = new Float32Array(maxGridWidth ** 2 * 5);
  const valid = new Uint8Array(maxGridWidth ** 2);
  const indices = new Uint16Array((maxGridWidth - 1) ** 2 * 6);
  let positionLocation;
  let textureLocation;
  let visibilityLocation;
  const textures = new Map();
  let contextLost = false;
  let disposed = false;
  const initializeResources = () => {
    program = createProgram(gl);
    buffer = gl.createBuffer();
    indexBuffer = gl.createBuffer();
    positionLocation = gl.getAttribLocation(program, "a_position");
    textureLocation = gl.getAttribLocation(program, "a_texture");
    visibilityLocation = gl.getAttribLocation(program, "a_visibility");
  };
  try { initializeResources(); }
  catch (error) { gl.getExtension("WEBGL_lose_context")?.loseContext(); throw error; }
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    if (disposed) return;
    contextLost = true;
    onRestore();
    textures.clear();
    meshes.clear();
    program = null;
    buffer = null;
    indexBuffer = null;
  });
  canvas.addEventListener("webglcontextrestored", () => {
    if (disposed) return;
    try {
      initializeResources();
      contextLost = false;
      onRestore();
    } catch {
      contextLost = true;
    }
  });

  const textureFor = (key, tile) => {
    const cached = textures.get(key);
    if (cached?.tile === tile) return cached.texture;
    if (cached) gl.deleteTexture(cached.texture);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (tile.bitmap) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        tile.bitmap,
      );
    } else
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        tile.width,
        tile.height,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        contiguousPixels(tile),
      );
    textures.set(key, { tile, texture });
    return texture;
  };

  const render = ({
    survey,
    targetOrder,
    tileIndices,
    tiles,
    minimumOrder,
    view,
    width,
    height,
    outputWidth,
    tileOutputFrame = view.center.frame,
    mapCoordinates = (coordinates) => coordinates,
    coordinateVisibility = () => 1,
  }) => {
    if (contextLost || !width || !height || !tileIndices.length)
      return { drawn: false, usedOrders: [], usedTileKeys: [] };
    const outputHeight = Math.max(
      1,
      Math.round((height / width) * outputWidth),
    );
    if (canvas.width !== outputWidth) canvas.width = outputWidth;
    if (canvas.height !== outputHeight) canvas.height = outputHeight;
    gl.viewport(0, 0, outputWidth, outputHeight);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.enableVertexAttribArray(positionLocation);
    gl.enableVertexAttribArray(textureLocation);
    gl.enableVertexAttribArray(visibilityLocation);
    gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 20, 0);
    gl.vertexAttribPointer(textureLocation, 2, gl.FLOAT, false, 20, 8);
    gl.vertexAttribPointer(visibilityLocation, 1, gl.FLOAT, false, 20, 16);

    const usedOrders = new Set();
    const usedTileKeys = new Set();
    const liveTextureKeys = new Set();
    let triangleCount = 0;
    // Curved HEALPix edges need more tessellation at wide fields. At close
    // fields eight subdivisions are already sub-pixel accurate.
    const subdivisions = view.fovDeg > 80 ? 16 : view.fovDeg > 30 ? 12 : 8;
    const gridWidth = subdivisions + 1;
    if (meshSurvey !== survey || meshFrame !== tileOutputFrame ||
        meshOrder !== targetOrder || meshSubdivisions !== subdivisions) {
      meshes.clear();
      meshSurvey = survey;
      meshFrame = tileOutputFrame;
      meshOrder = targetOrder;
      meshSubdivisions = subdivisions;
    }
    // Keep at most one viewport of geometry, independently of texture size.
    const activeMeshes = new Set(tileIndices.slice(0, 256));
    for (const key of meshes.keys()) if (!activeMeshes.has(key)) meshes.delete(key);
    for (const tileIndex of tileIndices) {
      const source = resolveTextureTile(
        tiles,
        targetOrder,
        tileIndex,
        minimumOrder,
      );
      if (!source) continue;
      const targetPosition = deinterleaveTileIndex(tileIndex, targetOrder);
      const scale = 2 ** (targetOrder - source.order);
      const sourceOffsetX = targetPosition.x % scale;
      const sourceOffsetY = targetPosition.y % scale;
      let mesh = meshes.get(tileIndex);
      if (!mesh) {
        mesh = [];
        for (let row = 0; row <= subdivisions; row++) {
          for (let col = 0; col <= subdivisions; col++) {
            mesh.push(hipsTilePointToEquatorial(
              survey, targetOrder, tileIndex, col / subdivisions,
              row / subdivisions, tileOutputFrame,
            ));
          }
        }
        if (activeMeshes.has(tileIndex)) meshes.set(tileIndex, mesh);
      }
      let point = 0;
      for (let row = 0; row <= subdivisions; row += 1) {
        const v = row / subdivisions;
        for (let column = 0; column <= subdivisions; column += 1, point++) {
          const u = column / subdivisions;
          const coordinates = mapCoordinates(mesh[point]);
          const projected = projectEquatorial(coordinates, view, width, height);
          valid[point] = projected ? 1 : 0;
          if (!projected) continue;
          const offset = point * 5;
          vertices[offset] = (projected.x / width) * 2 - 1;
          vertices[offset + 1] = 1 - (projected.y / height) * 2;
          vertices[offset + 2] = (sourceOffsetY + u) / scale;
          vertices[offset + 3] = (sourceOffsetX + v) / scale;
          vertices[offset + 4] = coordinateVisibility(coordinates);
        }
      }
      let count = 0;
      for (let row = 0; row < subdivisions; row += 1) {
        for (let column = 0; column < subdivisions; column += 1) {
          const topLeft = row * gridWidth + column;
          const topRight = topLeft + 1;
          const bottomLeft = topLeft + gridWidth;
          const bottomRight = bottomLeft + 1;
          if (valid[topLeft] && valid[bottomLeft] && valid[topRight]) {
            indices[count++] = topLeft;
            indices[count++] = bottomLeft;
            indices[count++] = topRight;
          }
          if (valid[topRight] && valid[bottomLeft] && valid[bottomRight]) {
            indices[count++] = topRight;
            indices[count++] = bottomLeft;
            indices[count++] = bottomRight;
          }
        }
      }
      if (!count) continue;
      gl.bindTexture(gl.TEXTURE_2D, textureFor(source.key, source.tile));
      gl.bufferData(
        gl.ARRAY_BUFFER,
        vertices.subarray(0, point * 5),
        gl.STREAM_DRAW,
      );
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices.subarray(0, count), gl.STREAM_DRAW);
      gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_SHORT, 0);
      triangleCount += count / 3;
      usedOrders.add(source.order);
      usedTileKeys.add(source.key);
      liveTextureKeys.add(source.key);
    }

    // GPU memory follows the decoded LRU rather than growing for the lifetime
    // of a long observing session.
    for (const [key, entry] of textures) {
      if (tiles.has(key) || liveTextureKeys.has(key)) continue;
      gl.deleteTexture(entry.texture);
      textures.delete(key);
    }
    gl.flush();
    return {
      drawn: triangleCount > 0,
      triangleCount,
      usedOrders: [...usedOrders].sort((a, b) => a - b),
      usedTileKeys: [...usedTileKeys],
    };
  };

  const destroy = () => {
    if (disposed) return;
    disposed = true;
    for (const entry of textures.values()) gl.deleteTexture(entry.texture);
    textures.clear();
    meshes.clear();
    meshSurvey = null;
    if (buffer) gl.deleteBuffer(buffer);
    if (indexBuffer) gl.deleteBuffer(indexBuffer);
    if (program) gl.deleteProgram(program);
    buffer = null;
    indexBuffer = null;
    program = null;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  return { render, destroy, isContextLost: () => contextLost };
}
