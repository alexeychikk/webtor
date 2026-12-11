/**
 * JASSUB's worker, drawing a frame only when its picture changed (ADR 0004 "Redraws"). JASSUB 2.5
 * clears and redraws the canvas on every video frame, and each new canvas frame costs the
 * compositor: at 1080p (software GL) the overlay dropped 3× the frames of the video alone.
 */
import { ASSRenderer } from 'jassub/dist/worker/worker.js';
import { assFrameKey, type AssImage } from './ass-frame';

declare const self: { HEAPU8RAW: Uint8Array<ArrayBuffer> };

const drawn = new WeakMap<ASSRenderer, string>();
const renderer = ASSRenderer.prototype;
const { _resizeCanvas: resizeCanvas, _setColorSpace: setColorSpace } = renderer;

renderer._draw = function (this: ASSRenderer, time: number, repaint = false) {
  const images = this._wasm.rawRender(time, Number(repaint)) as AssImage[] | null;
  if (!images) return;
  const key = assFrameKey(images);
  if (!repaint && drawn.get(this) === key) return;
  drawn.set(this, key);
  this._gpurender.render(images, self.HEAPU8RAW);
};

renderer._resizeCanvas = function (this: ASSRenderer, ...args) {
  drawn.delete(this);
  resizeCanvas.apply(this, args);
};

renderer._setColorSpace = function (this: ASSRenderer, ...args) {
  drawn.delete(this);
  setColorSpace.apply(this, args);
};
