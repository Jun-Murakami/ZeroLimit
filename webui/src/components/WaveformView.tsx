// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Jun Murakami
import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { Box } from '@mui/material';
import { juceBridge } from '../bridge/juce';
import { useJuceSliderState } from '../hooks/useJuceParam';
import { blitImage, canvasDpr, crisp, prepareCanvas, renderStaticLayer } from './meterCanvas';

// ============================================================================
// WaveformView
// ============================================================================
//  Pro-L 風のオシロスコープ表示。
//  - 右端が now、左に向かって過去へ流れる（右→左スクロール、約 7 秒ぶん）。
//  - 位相はマージ済みの絶対値（|L|,|R| の max）。
//  - 縦軸は 0 dB (top) ... -30 dB (bottom) の非線形スケール（他メーターと同じカーブ）。
//  - Threshold 値に応じて水平線を描き、入力が threshold を超えた slice では
//    実際の gain reduction 量ぶんだけ threshold 線から下方向に反転描画する。
//
// データは `waveformUpdate` イベント経由で slice 単位の配列を受け取り、
//  内部のリングバッファに書き込む。React state は使わず、canvas を直接更新して再レンダーを回避する。
//
// キャンバスは 3 枚を重ね、それぞれ変わったときだけ描き直す:
//  - base:    背景と dB グリッド。サイズが変わったときだけ。
//  - wave:    エンベロープ（青）・threshold 超過部分（灰）・GR（赤）。新しい slice が届いたとき /
//             threshold が動いたとき（rAF にまとめる）。グラデーションはサイズ（赤は threshold）ごとに
//             1 回だけ作り、エンベロープのパスは 1 回組んで青と灰の両方の塗りに使う。
//             slice の y 座標も書き込み時に 1 回だけ計算する（高さが変わったら全部計算し直す）。
//  - overlay: 右端の dB ラベル（縁取り + 影で重い）と threshold の破線。ラベルはサイズごとに画像へ
//             一度だけ描き、threshold が動いたら画像を重ね直して破線を引くだけ。
//  Threshold は値を購読しない（valueChangedEvent から直接描き直す）ので、ドラッグ中も再レンダしない。

const MIN_DB = -30;
const TARGET_DB_AT_MID = -15;
const LINEAR_AT_TARGET = (TARGET_DB_AT_MID - MIN_DB) / (0 - MIN_DB);
const VISUAL_EXPONENT = Math.log(0.5) / Math.log(Math.max(1e-6, LINEAR_AT_TARGET));

const dbToUnit = (db: number): number => {
  const clamped = Math.max(MIN_DB, Math.min(0, db));
  const linear = (clamped - MIN_DB) / (0 - MIN_DB);
  return Math.pow(linear, VISUAL_EXPONENT);
};
const dbToY = (db: number, h: number): number => h - dbToUnit(db) * h;

// リニア振幅 → dB（min クランプ）
const linToDb = (lin: number): number => {
  if (lin <= 1e-6) return MIN_DB;
  return 20 * Math.log10(lin);
};

// 描画ループで参照する定数は module-level に置いて毎フレームのアロケーションを避ける。
const DB_GRID_LEVELS: readonly number[] = [-3, -6, -9, -12, -18, -24];
const DB_SCALE_MARKS: ReadonlyArray<readonly [number, string]> = [
  [  0,   '0'],
  [ -3,  '-3'],
  [ -6,  '-6'],
  [ -9,  '-9'],
  [-12, '-12'],
  [-18, '-18'],
  [-24, '-24'],
  [-30, '-30'],
];

// waveformUpdate の生データ型
interface WaveformUpdateData {
  sliceHz?: number;
  peaks?: number[];  // linear amplitude per slice
  grDb?: number[];   // gain reduction in dB per slice (>= 0)
}

interface WaveformViewProps {
  width: number;
  height: number;
  seconds?: number;           // 表示秒数（既定 7）
  sliceHz?: number;           // スライスレート（既定 200）
  isResizing?: boolean;       // ウィンドウリサイズ中は描画をスキップ（負荷軽減）
}

// ---- base: 背景 + dB グリッド ----
const drawBase = (ctx: CanvasRenderingContext2D, cssW: number, cssH: number, dpr: number) => {
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = '#1a1a1a';
  ctx.fillRect(0, 0, cssW, cssH);

  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1;
  for (const db of DB_GRID_LEVELS) {
    const y = crisp(dbToY(db, cssH), dpr);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(cssW, y);
    ctx.stroke();
  }
};

// ---- 右端内側 dB 目盛りラベル（Threshold フェーダーと同じ刻み） ----
//  波形の上に重ねて、常に視認できるようにする。右端からインセットで配置。
//  波形色（青 / 薄灰 / 赤）が背景になっても読めるよう、
//    (1) Paper テーマと同じ濃いグレーのドロップシャドウ + (2) 同色のアウトライン を重ね掛け。
//    真っ黒だとコントラストが強すぎるので、Paper (#252525) に揃えて浮きすぎないよう調整。
const drawScaleLabels = (ctx: CanvasRenderingContext2D, cssW: number, cssH: number) => {
  ctx.save();
  ctx.font = '9px sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 2.5; // 9px フォントに対して太めに。ストローク後に fill で中抜き効果
  ctx.strokeStyle = 'rgba(37, 37, 37, 0.5)';
  ctx.fillStyle = 'rgba(255, 255, 255, 1)';
  ctx.shadowColor  = 'rgba(37, 37, 37, 0.75)';
  ctx.shadowBlur   = 3;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 1;
  for (const [db, label] of DB_SCALE_MARKS) {
    let y = dbToY(db, cssH);
    // 上下端はテキストが切れないよう画面内にクランプ
    const padY = 6;
    y = Math.max(padY, Math.min(cssH - padY, y));
    // アウトラインを先に描いてから塗り（文字を縁取る）。
    //  shadow は 1 回目の stroke で落ちれば十分なので、fill 時には shadow 無効化で輝度ロスを防ぐ。
    ctx.strokeText(label, cssW - 3, y);
    const prevShadow = ctx.shadowColor;
    ctx.shadowColor = 'rgba(0, 0, 0, 0)';
    ctx.fillText(label, cssW - 3, y);
    ctx.shadowColor = prevShadow;
  }
  ctx.restore();
};

// ============================================================================
// 3 枚のキャンバスとリングバッファ（React の外で描く）
// ============================================================================
class WaveformLayers {
  private base: HTMLCanvasElement | null = null;
  private wave: HTMLCanvasElement | null = null;
  private overlay: HTMLCanvasElement | null = null;
  private cssW = 0;
  private cssH = 0;
  private resizing = false;
  private threshold = 0;

  // 表示用リングバッファ（slice 単位）。サイズはスライスレート × 秒数。
  //  書き込み head（writeIdx）の位置が最古、writeIdx-1 が最新（毎回シフトするのは O(n) で高コストなため）。
  private peaks = new Float32Array(0);
  private grDbs = new Float32Array(0);
  private writeIdx = 0;
  // slice ごとのエンベロープ y（peakYHeight の高さで計算済み）。NaN = 未計算。
  private peakY = new Float64Array(0);
  private peakYHeight = Number.NaN;

  // wave 層のグラデーション（青・灰は高さ、赤は threshold 線の位置と高さごとに作る）
  private gradHeight = Number.NaN;
  private envGrad: CanvasGradient | null = null;
  private overGrad: CanvasGradient | null = null;
  private grGrad: CanvasGradient | null = null;
  private grGradFrom = Number.NaN;
  private grGradHeight = Number.NaN;

  // overlay 層の dB ラベル画像（サイズと解像度ごとに一度だけ描く）
  private labels: HTMLCanvasElement | null = null;
  private labelsKey = '';

  private rafId: number | null = null;
  private waveDirty = false;
  private overlayDirty = false;
  /** 3 枚を最後に描いた解像度（変わったら 3 枚とも描き直す）。 */
  private drawnDpr = 0;

  /** リングバッファを確保し直す（初回 & バッファ長が変わったとき）。 */
  allocate(len: number): void {
    this.peaks = new Float32Array(len);
    this.grDbs = new Float32Array(len);
    this.writeIdx = 0;
    this.peakY = new Float64Array(len);
    this.peakYHeight = Number.NaN;
  }

  attach(base: HTMLCanvasElement | null, wave: HTMLCanvasElement | null, overlay: HTMLCanvasElement | null): void {
    this.base = base;
    this.wave = wave;
    this.overlay = overlay;
  }

  /**
   * サイズ / リサイズ中フラグを反映する。リサイズ中はキャンバスの bitmap 再確保も描画もしない
   *  （CSS サイズだけ追従し、bitmap はブラウザが自動スケール）。リサイズが終わったら 3 枚とも描き直す。
   */
  setSize(cssW: number, cssH: number, resizing: boolean): void {
    this.cssW = cssW;
    this.cssH = cssH;
    this.resizing = resizing;
    if (!resizing) this.drawAll();
  }

  /** threshold が変わったら overlay（破線）と wave（灰・赤）を次のフレームで描き直す。 */
  setThreshold(db: number): void {
    if (db === this.threshold) return;
    this.threshold = db;
    this.request(true, true);
  }

  /** waveformUpdate の slice を書き込み、wave を次のフレームで描き直す。 */
  push(ps: number[], gs: number[], n: number): void {
    const peaks = this.peaks;
    const grDbs = this.grDbs;
    const len = peaks.length;
    if (len === 0) return;
    const yHeight = this.peakYHeight;
    const hasY = !Number.isNaN(yHeight);
    let w = this.writeIdx;
    for (let i = 0; i < n; ++i) {
      peaks[w] = ps[i];
      grDbs[w] = gs[i];
      // y は書き込み時に 1 回だけ（Float32Array に入った値から計算する = 描画時に読むのと同じ値）
      if (hasY) this.peakY[w] = dbToY(linToDb(peaks[w]), yHeight);
      w = (w + 1) % len;
    }
    this.writeIdx = w;
    this.request(true, false);
  }

  /** mount 中の rAF を止める。 */
  dispose(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.rafId = null;
  }

  private request(wave: boolean, overlay: boolean): void {
    this.waveDirty ||= wave;
    this.overlayDirty ||= overlay;
    if (this.rafId === null) this.rafId = requestAnimationFrame(this.flush);
  }

  private flush = (): void => {
    this.rafId = null;
    // リサイズ中は描画コスト（ポリゴン + ラベル）をまるごとスキップ（終了時に drawAll で描き直す）。
    if (this.resizing) return;
    const dpr = canvasDpr();
    if (dpr !== this.drawnDpr) {
      this.drawAll();
      return;
    }
    if (this.overlayDirty) this.drawOverlay(dpr);
    if (this.waveDirty) this.drawWave(dpr);
    this.overlayDirty = false;
    this.waveDirty = false;
  };

  private drawAll(): void {
    const dpr = canvasDpr();
    this.drawnDpr = dpr;
    if (this.base) {
      const ctx = prepareCanvas(this.base, this.cssW, this.cssH, dpr);
      if (ctx) drawBase(ctx, this.cssW, this.cssH, dpr);
    }
    this.drawOverlay(dpr);
    this.drawWave(dpr);
    this.overlayDirty = false;
    this.waveDirty = false;
  }

  // ---- overlay: dB ラベル（画像）+ Threshold 水平線 ----
  private drawOverlay(dpr: number): void {
    const canvas = this.overlay;
    if (!canvas) return;
    const cssW = this.cssW;
    const cssH = this.cssH;
    const ctx = prepareCanvas(canvas, cssW, cssH, dpr);
    if (!ctx) return;
    ctx.clearRect(0, 0, cssW, cssH);

    const key = `${cssW}x${cssH}@${dpr}`;
    if (!this.labels || this.labelsKey !== key) {
      this.labels = renderStaticLayer(canvas.width, canvas.height, dpr, (l) => drawScaleLabels(l, cssW, cssH));
      this.labelsKey = key;
    }
    blitImage(ctx, this.labels, dpr);

    const threshold = this.threshold;
    if (threshold < 0) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      const y = crisp(dbToY(threshold, cssH), dpr);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(cssW, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // ---- wave: エンベロープ（青）+ threshold 超過（灰）+ GR（赤） ----
  private drawWave(dpr: number): void {
    const canvas = this.wave;
    if (!canvas) return;
    const cssW = this.cssW;
    const cssH = this.cssH;
    const ctx = prepareCanvas(canvas, cssW, cssH, dpr);
    if (!ctx) return;
    ctx.clearRect(0, 0, cssW, cssH);

    const threshold = this.threshold;
    const peaks = this.peaks;
    const grDbs = this.grDbs;
    const peakY = this.peakY;
    const writeIdx = this.writeIdx;
    const len = peaks.length;
    if (len === 0) return;

    // 高さが変わったら slice の y を全部計算し直す
    if (this.peakYHeight !== cssH) {
      for (let i = 0; i < len; ++i) peakY[i] = dbToY(linToDb(peaks[i]), cssH);
      this.peakYHeight = cssH;
    }
    if (this.gradHeight !== cssH) {
      // 上端はテーマプライマリシアン α=1.0、上〜中段にかけて滑らかにフェードし、
      //  下 10% 付近で一気に抜ける非線形カーブ。
      //  中段もしっかりグラデーションが見える明るさを保ちつつ、底は暗く沈める。
      const envGrad = ctx.createLinearGradient(0, 0, 0, cssH);
      envGrad.addColorStop(0.00, 'rgba(79,195,247,1.00)');
      envGrad.addColorStop(0.35, 'rgba(79,195,247,0.85)');
      envGrad.addColorStop(0.70, 'rgba(79,195,247,0.50)');
      envGrad.addColorStop(0.92, 'rgba(79,195,247,0.10)');
      envGrad.addColorStop(1.00, 'rgba(79,195,247,0.02)');
      // グレーは控えめにして下のシアンが透けるようにする。エンベロープと同じ曲線に揃える。
      const overGrad = ctx.createLinearGradient(0, 0, 0, cssH);
      overGrad.addColorStop(0.00, 'rgba(160,160,160,1.00)');
      overGrad.addColorStop(0.35, 'rgba(160,160,160,0.85)');
      overGrad.addColorStop(0.70, 'rgba(160,160,160,0.50)');
      overGrad.addColorStop(0.92, 'rgba(160,160,160,0.10)');
      overGrad.addColorStop(1.00, 'rgba(160,160,160,0.02)');
      this.envGrad = envGrad;
      this.overGrad = overGrad;
      this.gradHeight = cssH;
    }

    // ---- 波形エンベロープ ----
    //  x 軸: 右端 = now, 左端 = 7 秒前。
    //  1 slice = cssW / len [px]。slice 数 > width のときは 1 px 未満でも線で埋める。
    //  peaks[] の「最新」は writeIdx-1（mod len）、「最古」は writeIdx。
    //  ZeroEQ のスペアナと揃えて、縦グラデーションで塗る（上端が濃く、底にかけてフェード）。
    //  スペアナと違い波形ラン表示にはアウトライン（境界線）は引かない。
    //  パスは 1 回だけ組み、青と灰の両方の塗りに使う。
    const pxPerSlice = cssW / len;
    const envelope = new Path2D();
    envelope.moveTo(0, cssH);
    for (let i = 0; i < len; ++i) {
      const bufIdx = (writeIdx + i) % len;
      envelope.lineTo(i * pxPerSlice, peakY[bufIdx]);
    }
    envelope.lineTo(cssW, cssH);
    envelope.closePath();
    ctx.fillStyle = this.envGrad!;
    ctx.fill(envelope);

    // ---- Threshold 超過部分のハイライト（threshold より上を薄グレーで塗り直す） ----
    //  しきい値を上回るサンプルだけ抽出して、"削られる予定の部分" として薄グレー表示。
    //  実際の音は threshold でクリップされているので、ここは「仮想入力ピーク」を示すだけ。
    //  エンベロープと同じく上→下でフェードするグラデーションにして浮きすぎないようにする。
    const yThreshold = dbToY(threshold, cssH);
    if (yThreshold > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, cssW, yThreshold);
      ctx.clip();
      ctx.fillStyle = this.overGrad!;
      ctx.fill(envelope);
      ctx.restore();
    }

    // ---- GR を threshold 線から下方向に反転描画 ----
    //  実 GR dB ぶんだけ threshold の下に "引きずり下ろし" 表示。
    //  = threshold - grDb の位置まで塗る。範囲は min 0 dB（底）まで。
    //  縦グラデーションは threshold 線起点で、下に向かってフェード。深い GR ほど薄く残る。
    if (yThreshold < cssH) {
      // GR も同じプロファイル: threshold 線直下は濃い赤、中段まで徐々に薄くなり、底で急抜け。
      if (!this.grGrad || this.grGradFrom !== yThreshold || this.grGradHeight !== cssH) {
        const grGrad = ctx.createLinearGradient(0, yThreshold, 0, cssH);
        grGrad.addColorStop(0.00, 'rgba(255,82,82,0.75)');
        grGrad.addColorStop(0.35, 'rgba(255,82,82,0.60)');
        grGrad.addColorStop(0.70, 'rgba(255,82,82,0.35)');
        grGrad.addColorStop(0.92, 'rgba(255,82,82,0.07)');
        grGrad.addColorStop(1.00, 'rgba(255,82,82,0.02)');
        this.grGrad = grGrad;
        this.grGradFrom = yThreshold;
        this.grGradHeight = cssH;
      }
      ctx.fillStyle = this.grGrad;
      ctx.beginPath();
      ctx.moveTo(0, yThreshold);
      for (let i = 0; i < len; ++i) {
        const bufIdx = (writeIdx + i) % len;
        const gr = grDbs[bufIdx];
        const x = i * pxPerSlice;
        if (gr <= 0.01) {
          ctx.lineTo(x, yThreshold);
          continue;
        }
        const reducedDb = Math.max(MIN_DB, threshold - gr);
        ctx.lineTo(x, dbToY(reducedDb, cssH));
      }
      ctx.lineTo(cssW, yThreshold);
      ctx.closePath();
      ctx.fill();
    }
  }
}

// 描画状態は最初にそれを使う effect で作る（render 中に ref を書かない）。
const layersOf = (ref: React.RefObject<WaveformLayers | null>): WaveformLayers => {
  if (!ref.current) ref.current = new WaveformLayers();
  return ref.current;
};

export const WaveformView: React.FC<WaveformViewProps> = ({
  width,
  height,
  seconds = 7,
  sliceHz = 200,
  isResizing = false,
}) => {
  // Threshold は value を購読しない（useJuceSliderState）。変化は valueChangedEvent から直接
  //  キャンバスへ描くので、Threshold ドラッグ中もこのコンポーネント（と App）は再レンダしない。
  const thresholdState = useJuceSliderState('THRESHOLD');
  const baseRef = useRef<HTMLCanvasElement>(null);
  const waveRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  // 描画状態（リングバッファ・キャッシュ・rAF）。effect の中でだけ触る。
  const layersRef = useRef<WaveformLayers | null>(null);

  const bufferLen = Math.max(16, Math.round(sliceHz * seconds));

  // ring buffer の確保は render 中ではなく layout effect で行う（render 中の ref 書き込みを避ける）。
  //  初回 & bufferLen 変化時に確保し直し、write head もリセットする。
  //  描画 layout effect より前に宣言しているので、確保 → 初回描画の順で実行される。
  useLayoutEffect(() => {
    const layers = layersOf(layersRef);
    layers.allocate(bufferLen);
  }, [bufferLen]);

  // Threshold の購読（外部システム）。初期値を入れてから変化を待つ。
  //  サイズの layout effect より前に宣言して、初回描画が最初から正しい threshold で描かれるようにする。
  useLayoutEffect(() => {
    const layers = layersOf(layersRef);
    if (!thresholdState) return;
    layers.setThreshold(thresholdState.getScaledValue());
    const id = thresholdState.valueChangedEvent.addListener(() => {
      layers.setThreshold(thresholdState.getScaledValue());
    });
    return () => thresholdState.valueChangedEvent.removeListener(id);
  }, [thresholdState]);

  // サイズ / リサイズ中フラグの反映。リサイズが終わる（isResizing が false に戻る）と 3 枚とも描き直す。
  useLayoutEffect(() => {
    const layers = layersOf(layersRef);
    layers.attach(baseRef.current, waveRef.current, overlayRef.current);
    layers.setSize(width, height, isResizing);
  }, [width, height, bufferLen, isResizing]);

  // unmount で描画待ちの rAF を止める。
  useEffect(() => {
    const layers = layersOf(layersRef);
    return () => layers.dispose();
  }, []);

  // waveformUpdate イベントを購読して ring buffer に書き込み、次のフレームで wave 層を描き直す。
  //  イベント配信元 (C++ 側 60Hz タイマ) が描画トリガーを兼ねる。
  //
  //  60Hz 化のちらつき対策: 新しい slice が無い / ペイロードが空のイベントが届いた場合は
  //  早期 return で redraw を走らせない。canvas 画素は前フレームのまま残るので、
  //  "描画データが落ちた場合は前のフレームを保持" という挙動になる。
  //  C++ 側も available == 0 のときは emit しないので、通常この分岐には落ちない想定。
  useEffect(() => {
    const id = juceBridge.addEventListener('waveformUpdate', (d: unknown) => {
      const wf = d as WaveformUpdateData;
      const ps = wf.peaks;
      const gs = wf.grDb;
      if (!ps || !gs) return;
      const n = Math.min(ps.length, gs.length);
      if (n === 0) return;  // 前フレーム保持
      layersRef.current?.push(ps, gs, n);
    });
    return () => juceBridge.removeEventListener(id);
  }, []);

  // 3 枚とも同じ箱（border-box: width × height、枠 1px、角丸 2px）に重ねる。枠を描くのは一番下だけで、
  //  上の 2 枚は透明な枠で同じ内側の領域（= 同じ拡大率と角の切り抜き）にそろえる。
  const layer = { position: 'absolute', left: 0, top: 0, display: 'block', width, height, borderRadius: 2 } as const;
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
      <div style={{ position: 'relative', width, height, contain: 'strict' }}>
        <canvas ref={baseRef} style={{ ...layer, border: '1px solid #333' }} />
        <canvas ref={waveRef} style={{ ...layer, border: '1px solid transparent' }} />
        <canvas ref={overlayRef} style={{ ...layer, border: '1px solid transparent' }} />
      </div>
    </Box>
  );
};
