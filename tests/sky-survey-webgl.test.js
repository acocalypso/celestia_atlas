import test from "node:test";
import assert from "node:assert/strict";
import { createSkySurveyWebglRenderer } from "../src/core/sky-survey-webgl.js";
import { hipsTilePointToEquatorial } from "../src/core/sky-survey.js";

test("tile geometry survives panning while texture, projection and visibility stay live", () => {
  const uploads = new Map();
  const gl = new Proxy({
    ARRAY_BUFFER: 1, ELEMENT_ARRAY_BUFFER: 2,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    bufferData: (target, data) => uploads.set(target, data.slice()),
    drawElements(_mode, count) {
      const indices = uploads.get(2);
      assert.equal(indices.length, count);
      assert.ok(Math.max(...indices) < uploads.get(1).length / 5);
    },
  }, { get: (target, key) => target[key] ?? (() => {}) });
  const canvas = { getContext: () => gl, addEventListener() {} };
  const renderer = createSkySurveyWebglRenderer(canvas);
  const survey = { key: "sky", url: "test", maxOrder: 3, tileWidth: 64 };
  const center = hipsTilePointToEquatorial(survey, 3, 1, 0.5, 0.5);
  const tile = { bitmap: {} };
  const options = {
    survey, targetOrder: 3, tileIndices: [1], minimumOrder: 0,
    tiles: new Map([["2:0", tile]]), view: { center, fovDeg: 70 },
    width: 400, height: 600, outputWidth: 400,
  };
  let first;
  options.mapCoordinates = (point) => { first ??= point; return point; };
  assert.deepEqual(renderer.render(options).usedOrders, [2]);
  const initial = uploads.get(1);
  assert.equal(initial.length, 13 * 13 * 5);
  assert.equal(initial[3], 0.5);
  const originalPoint = first;
  first = undefined;
  options.tiles.set("3:1", tile);
  options.view.center = { ...center, raDeg: center.raDeg + 1 };
  options.coordinateVisibility = () => -1;
  assert.deepEqual(renderer.render(options).usedOrders, [3]);
  assert.equal(first, originalPoint);
  assert.notEqual(uploads.get(1)[0], initial[0]);
  assert.equal(uploads.get(1)[3], 0);
  assert.equal(uploads.get(1)[4], -1);
  options.view.fovDeg = 15;
  renderer.render(options);
  assert.equal(uploads.get(1).length, 9 * 9 * 5);
  first = undefined;
  options.tileOutputFrame = "J2000";
  renderer.render(options);
  assert.equal(first.frame, "J2000");
  renderer.destroy();
});
