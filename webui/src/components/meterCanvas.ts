// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Jun Murakami
//
// メーター / 波形キャンバス共通の下回り（VUMeter.tsx と WaveformView.tsx で共有）。
//  コンポーネント以外の export は Fast Refresh のため別ファイル。

/** 解像度の上限。devicePixelRatio がこれより大きくても 2 倍で描く。 */
const MAX_DPR = 2;

export const canvasDpr = (): number => Math.min(MAX_DPR, Math.max(1, window.devicePixelRatio || 1));

/**
 * キャンバスのバッキングストアを CSS サイズ × dpr に合わせ、CSS ピクセル座標の ctx を返す。
 *  サイズは変わったときだけ代入する（同じ値でも代入するとバッキングストアの作り直しになる）。
 */
export function prepareCanvas(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number,
  dpr: number,
): CanvasRenderingContext2D | null {
  const pw = Math.round(cssW * dpr);
  const ph = Math.round(cssH * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = false;
  return ctx;
}

/** 1 デバイスピクセル幅の線がピクセル行にぴったり乗る y。 */
export const crisp = (v: number, dpr: number): number => Math.round(v * dpr) / dpr + 0.5 / dpr;

/**
 * 動かない目盛り・ラベルを、描画先キャンバスと同じ解像度（pw × ph）の画像へ一度だけ描く。
 *  毎フレームは blitImage で等倍コピーするだけにする（テキストや影の描画を毎回しない）。
 */
export function renderStaticLayer(
  pw: number,
  ph: number,
  dpr: number,
  draw: (ctx: CanvasRenderingContext2D) => void,
): HTMLCanvasElement {
  const image = document.createElement('canvas');
  image.width = pw;
  image.height = ph;
  const ctx = image.getContext('2d');
  if (ctx) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    draw(ctx);
  }
  return image;
}

/** renderStaticLayer の画像を等倍で重ねる（変換を外して画素をそのまま）。 */
export function blitImage(ctx: CanvasRenderingContext2D, image: HTMLCanvasElement, dpr: number): void {
  // サイズ 0 の画像は drawImage が例外を投げるので描かない（ウィンドウを極端に縮めたとき）。
  if (image.width === 0 || image.height === 0) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(image, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
